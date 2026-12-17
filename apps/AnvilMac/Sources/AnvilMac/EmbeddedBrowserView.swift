import AppKit
import SwiftUI
import WebKit

// MARK: - Browser Models

struct BrowserConsoleEntryItem: Identifiable, Equatable {
    let id: String
    let level: String // "log" | "warn" | "error" | "network"
    let message: String
    let source: String?
    let timestamp: Int
}

struct BrowserTabSummaryItem: Identifiable, Equatable {
    let id: String
    let title: String
    let url: String
    let isLoading: Bool
    let errorCount: Int

    var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if let host = URL(string: url)?.host, !host.isEmpty { return host }
        return "New Tab"
    }
}

/// Breaks the `WKUserContentController -> WKScriptMessageHandler` retain cycle.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private let tabId: String
    weak var owner: BrowserController?

    init(tabId: String, owner: BrowserController) {
        self.tabId = tabId
        self.owner = owner
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let body = message.body
        let tid = tabId
        Task { @MainActor [weak owner] in
            owner?.handleConsoleMessage(tabId: tid, body: body)
        }
    }
}

private final class BrowserTabState {
    let id: String
    let webView: WKWebView
    var title: String = ""
    var url: String = ""
    var isLoading: Bool = false
    var canGoBack: Bool = false
    var canGoForward: Bool = false
    var estimatedProgress: Double = 0
    var consoleLogs: [BrowserConsoleEntryItem] = []
    var observations: [NSKeyValueObservation] = []

    init(id: String, webView: WKWebView) {
        self.id = id
        self.webView = webView
    }
}

// MARK: - Multi-Tab Browser Controller

@MainActor
final class BrowserController: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate {
    @Published var currentUrl: String = ""
    @Published var urlInput: String = ""
    @Published var pageTitle: String = ""
    @Published var isLoading: Bool = false
    @Published var canGoBack: Bool = false
    @Published var canGoForward: Bool = false
    @Published var estimatedProgress: Double = 0
    @Published var manualTakeover: Bool = false
    @Published var agentActivity: String? = nil
    @Published var lastError: String? = nil
    @Published var tabs: [BrowserTabSummaryItem] = []
    @Published var activeTabId: String = ""
    @Published var activeConsoleLogs: [BrowserConsoleEntryItem] = []

    private var tabStates: [BrowserTabState] = []
    private var tabCounter: Int = 0
    private var navigationWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var tempFilesCreated: [URL] = []
    private let useNonPersistentStore: Bool

    private static let isolatedStoreId = UUID(uuidString: "A4F2B7C1-5D89-4E3A-9B12-7F6E5D4C3B2A")!
    private static let consoleHandlerName = "anvilBrowserConsole"
    private static let maxConsoleEntriesPerTab = 200
    private static let maxTabs = 12

    var webView: WKWebView {
        activeTabState.webView
    }

    private var activeTabState: BrowserTabState {
        if let found = tabStates.first(where: { $0.id == activeTabId }) {
            return found
        }
        return tabStates[0]
    }

    var activeErrorCount: Int {
        activeConsoleLogs.filter { $0.level == "error" || $0.level == "network" }.count
    }

    deinit {
        for file in tempFilesCreated {
            try? FileManager.default.removeItem(at: file)
        }
    }

    init(ephemeral: Bool = false) {
        self.useNonPersistentStore = ephemeral
        super.init()
        _ = createTab(initialUrl: nil, select: true)
    }

    // MARK: - Tab Lifecycle

    @discardableResult
    func createTab(initialUrl: URL? = nil, select: Bool = true) -> String {
        if tabStates.count >= Self.maxTabs {
            // Reuse oldest non-active tab if cap reached
            if let victim = tabStates.first(where: { $0.id != activeTabId }) {
                closeTab(id: victim.id)
            }
        }

        tabCounter += 1
        let tabId = "tab-\(tabCounter)"

        let config = WKWebViewConfiguration()
        config.websiteDataStore = useNonPersistentStore
            ? WKWebsiteDataStore.nonPersistent()
            : WKWebsiteDataStore(forIdentifier: Self.isolatedStoreId)
        config.preferences.isElementFullscreenEnabled = true

        let ucc = WKUserContentController()
        let proxy = WeakScriptMessageHandler(tabId: tabId, owner: self)
        ucc.add(proxy, name: Self.consoleHandlerName)
        ucc.addUserScript(WKUserScript(
            source: Self.consoleCaptureScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        config.userContentController = ucc

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = true
        wv.customUserAgent =
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15"

        let state = BrowserTabState(id: tabId, webView: wv)

        state.observations.append(
            wv.observe(\.estimatedProgress, options: [.new]) { [weak self] wv, _ in
                Task { @MainActor [weak self] in
                    guard let self, let tab = self.tabStates.first(where: { $0.id == tabId }) else { return }
                    tab.estimatedProgress = wv.estimatedProgress
                    if self.activeTabId == tabId {
                        self.estimatedProgress = tab.estimatedProgress
                    }
                }
            }
        )
        state.observations.append(
            wv.observe(\.url, options: [.new]) { [weak self] wv, _ in
                Task { @MainActor [weak self] in
                    guard let self, let tab = self.tabStates.first(where: { $0.id == tabId }) else { return }
                    tab.url = wv.url?.absoluteString ?? ""
                    tab.canGoBack = wv.canGoBack
                    tab.canGoForward = wv.canGoForward
                    self.syncPublishedState()
                }
            }
        )
        state.observations.append(
            wv.observe(\.title, options: [.new]) { [weak self] wv, _ in
                Task { @MainActor [weak self] in
                    guard let self, let tab = self.tabStates.first(where: { $0.id == tabId }) else { return }
                    tab.title = wv.title ?? ""
                    self.syncPublishedState()
                }
            }
        )

        tabStates.append(state)
        if select || activeTabId.isEmpty {
            activeTabId = tabId
        }
        if let initialUrl {
            state.url = initialUrl.absoluteString
            wv.load(URLRequest(url: initialUrl))
        }
        syncPublishedState()
        return tabId
    }

    @discardableResult
    func switchTab(id: String) -> Bool {
        guard tabStates.contains(where: { $0.id == id }) else { return false }
        activeTabId = id
        lastError = nil
        syncPublishedState()
        return true
    }

    private func disposeTab(_ tab: BrowserTabState) {
        tab.observations.removeAll()
        tab.webView.stopLoading()
        tab.webView.loadHTMLString("", baseURL: nil)
        tab.webView.configuration.userContentController.removeScriptMessageHandler(forName: Self.consoleHandlerName)
        tab.webView.removeFromSuperview()
    }

    @discardableResult
    func closeTab(id: String) -> Bool {
        guard let idx = tabStates.firstIndex(where: { $0.id == id }) else { return false }
        let removed = tabStates.remove(at: idx)
        disposeTab(removed)
        lastError = nil

        if tabStates.isEmpty {
            _ = createTab(initialUrl: nil, select: true)
        } else if activeTabId == id {
            let nextIdx = min(idx, tabStates.count - 1)
            activeTabId = tabStates[nextIdx].id
        }
        syncPublishedState()
        return true
    }

    func closeOtherTabs(keeping id: String) {
        guard tabStates.contains(where: { $0.id == id }) else { return }
        let toClose = tabStates.filter { $0.id != id }
        for tab in toClose {
            disposeTab(tab)
        }
        tabStates.removeAll { $0.id != id }
        activeTabId = id
        lastError = nil
        syncPublishedState()
    }

    func closeAllTabs() {
        for tab in tabStates {
            disposeTab(tab)
        }
        tabStates.removeAll()
        lastError = nil
        _ = createTab(initialUrl: nil, select: true)
        syncPublishedState()
    }

    func clearActiveConsole() {
        activeTabState.consoleLogs.removeAll()
        syncPublishedState()
    }

    private func syncPublishedState() {
        let active = activeTabState
        currentUrl = active.url
        if !active.url.isEmpty {
            urlInput = active.url
        } else if currentUrl.isEmpty {
            urlInput = ""
        }
        pageTitle = active.title
        isLoading = active.isLoading
        canGoBack = active.canGoBack
        canGoForward = active.canGoForward
        estimatedProgress = active.estimatedProgress
        activeConsoleLogs = active.consoleLogs

        tabs = tabStates.map { tab in
            BrowserTabSummaryItem(
                id: tab.id,
                title: tab.title,
                url: tab.url,
                isLoading: tab.isLoading,
                errorCount: tab.consoleLogs.filter { $0.level == "error" || $0.level == "network" }.count
            )
        }
    }

    // MARK: - Console Capture Handler

    func handleConsoleMessage(tabId: String, body: Any) {
        guard let dict = body as? [String: Any],
              let tab = tabStates.first(where: { $0.id == tabId }) else { return }

        let level = (dict["level"] as? String) ?? "log"
        let message = String(((dict["message"] as? String) ?? "").prefix(1500))
        guard !message.isEmpty else { return }
        let source = dict["source"] as? String
        let ts = (dict["timestamp"] as? Int) ?? Int(Date().timeIntervalSince1970 * 1000)

        let entry = BrowserConsoleEntryItem(
            id: UUID().uuidString,
            level: level,
            message: message,
            source: source,
            timestamp: ts
        )
        tab.consoleLogs.append(entry)
        if tab.consoleLogs.count > Self.maxConsoleEntriesPerTab {
            tab.consoleLogs.removeFirst(tab.consoleLogs.count - Self.maxConsoleEntriesPerTab)
        }
        syncPublishedState()
    }

    // MARK: - User Navigation Controls

    func navigateUserInput(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        lastError = nil

        let targetUrl: URL?
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") {
            targetUrl = URL(string: trimmed)
        } else if trimmed.contains(" ") || !trimmed.contains(".") {
            let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? trimmed
            targetUrl = URL(string: "https://duckduckgo.com/?q=\(encoded)")
        } else {
            targetUrl = URL(string: "https://\(trimmed)")
        }

        if let url = targetUrl {
            urlInput = url.absoluteString
            webView.load(URLRequest(url: url))
        }
    }

    func goBack() {
        if webView.canGoBack { webView.goBack() }
    }

    func goForward() {
        if webView.canGoForward { webView.goForward() }
    }

    func reloadOrStop() {
        if isLoading {
            webView.stopLoading()
        } else {
            webView.reload()
        }
    }

    func openInSafari() {
        if let url = webView.url {
            NSWorkspace.shared.open(url)
        }
    }

    func clearBrowserData() {
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        webView.configuration.websiteDataStore.removeData(ofTypes: types, modifiedSince: .distantPast) {}
    }

    func capturePngData() async -> Data? {
        let config = WKSnapshotConfiguration()
        return await withCheckedContinuation { cont in
            webView.takeSnapshot(with: config) { image, _ in
                guard let image,
                      let tiff = image.tiffRepresentation,
                      let rep = NSBitmapImageRep(data: tiff),
                      let png = rep.representation(using: .png, properties: [:]) else {
                    cont.resume(returning: nil)
                    return
                }
                cont.resume(returning: png)
            }
        }
    }

    /// Captures a high-clarity viewport snapshot and prepares a bandwidth-friendly JPEG (capped at 1440px width)
    /// for multimodal LLM vision inspection alongside the full PNG file.
    func captureVisionSnapshot() async -> (pngData: Data, base64: String, mediaType: String)? {
        let config = WKSnapshotConfiguration()
        return await withCheckedContinuation { cont in
            webView.takeSnapshot(with: config) { image, _ in
                guard let image,
                      let tiff = image.tiffRepresentation,
                      let rep = NSBitmapImageRep(data: tiff),
                      let png = rep.representation(using: .png, properties: [:]) else {
                    cont.resume(returning: nil)
                    return
                }

                // Scale down Retina screenshots > 1440px wide so multimodal calls stay fast
                let maxDim: CGFloat = 1440
                let size = image.size
                let targetImage: NSImage
                if size.width > maxDim && size.width > 0 {
                    let scale = maxDim / size.width
                    let newSize = NSSize(width: floor(size.width * scale), height: floor(size.height * scale))
                    let resized = NSImage(size: newSize)
                    resized.lockFocus()
                    NSGraphicsContext.current?.imageInterpolation = .high
                    image.draw(in: NSRect(origin: .zero, size: newSize), from: NSRect(origin: .zero, size: size), operation: .copy, fraction: 1.0)
                    resized.unlockFocus()
                    targetImage = resized
                } else {
                    targetImage = image
                }

                if let scaledTiff = targetImage.tiffRepresentation,
                   let scaledRep = NSBitmapImageRep(data: scaledTiff),
                   let jpeg = scaledRep.representation(using: .jpeg, properties: [.compressionFactor: 0.82]) {
                    cont.resume(returning: (png, jpeg.base64EncodedString(), "image/jpeg"))
                } else {
                    cont.resume(returning: (png, png.base64EncodedString(), "image/png"))
                }
            }
        }
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard let tab = tabStates.first(where: { $0.webView === webView }) else { return }
        tab.isLoading = true
        tab.consoleLogs.removeAll()
        if tab.id == activeTabId {
            lastError = nil
        }
        tab.canGoBack = webView.canGoBack
        tab.canGoForward = webView.canGoForward
        syncPublishedState()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let tab = tabStates.first(where: { $0.webView === webView }) else { return }
        tab.isLoading = false
        tab.url = webView.url?.absoluteString ?? ""
        tab.title = webView.title ?? ""
        tab.canGoBack = webView.canGoBack
        tab.canGoForward = webView.canGoForward
        syncPublishedState()
        if tab.id == activeTabId {
            resumeNavigationWaiters()
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleNavFailure(webView: webView, error: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleNavFailure(webView: webView, error: error)
    }

    private func handleNavFailure(webView: WKWebView, error: Error) {
        guard let tab = tabStates.first(where: { $0.webView === webView }) else { return }
        tab.isLoading = false
        let nsErr = error as NSError
        if nsErr.code != NSURLErrorCancelled, tab.id == activeTabId {
            lastError = error.localizedDescription
        }
        syncPublishedState()
        if tab.id == activeTabId {
            resumeNavigationWaiters()
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // Open target="_blank" links in a new managed tab
        if navigationAction.targetFrame == nil, let url = navigationAction.request.url {
            _ = createTab(initialUrl: url, select: true)
        }
        return nil
    }

    private func resumeNavigationWaiters() {
        let waiters = navigationWaiters
        navigationWaiters.removeAll()
        for (_, cont) in waiters {
            cont.resume()
        }
    }

    private func waitForNavigation(timeoutSec: Double = 12.0) async {
        let waiterId = UUID()
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            navigationWaiters[waiterId] = cont
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(timeoutSec * 1_000_000_000))
                if let pending = self?.navigationWaiters.removeValue(forKey: waiterId) {
                    pending.resume()
                }
            }
        }
    }

    private func waitForDomSettle() async {
        let js = """
        await new Promise((resolve) => {
          const done = () => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
          if (document.readyState === 'complete' || document.readyState === 'interactive') {
            done();
          } else {
            window.addEventListener('DOMContentLoaded', done, { once: true });
            setTimeout(done, 500);
          }
        });
        """
        _ = try? await webView.callAsyncJavaScript(js, contentWorld: .page)
    }

    func trackTempFile(_ url: URL) {
        tempFilesCreated.append(url)
        if tempFilesCreated.count > 20 {
            let old = tempFilesCreated.removeFirst()
            try? FileManager.default.removeItem(at: old)
        }
    }

    private func serializedTabsPayload() -> [[String: Any]] {
        tabStates.map { tab in
            [
                "id": tab.id,
                "title": tab.title,
                "url": tab.url,
                "active": tab.id == activeTabId,
            ]
        }
    }

    // MARK: - RPC Command Dispatcher

    func executeRpcCommand(_ data: [String: Any]) async -> [String: Any] {
        let action = (data["action"] as? String) ?? ""

        let readOnlyActions: Set<String> = ["get_url", "snapshot", "console_logs", "list_tabs", "screenshot"]
        if manualTakeover && !readOnlyActions.contains(action) {
            return [
                "ok": false,
                "error": "User has enabled Manual Control in the embedded browser. Wait for the user to hand back control before interacting.",
            ]
        }

        agentActivity = "Agent: \(action)..."
        defer { agentActivity = nil }

        switch action {
        case "list_tabs":
            return [
                "ok": true,
                "url": webView.url?.absoluteString ?? "",
                "title": webView.title ?? "",
                "activeTabId": activeTabId,
                "tabs": serializedTabsPayload(),
            ]

        case "new_tab":
            var initialUrl: URL? = nil
            if let rawUrl = data["url"] as? String, !rawUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                guard let parsed = URL(string: rawUrl),
                      let scheme = parsed.scheme?.lowercased(),
                      scheme == "http" || scheme == "https" else {
                    return ["ok": false, "error": "Invalid or disallowed URL. Only http:// and https:// are permitted."]
                }
                initialUrl = parsed
            }
            let newId = createTab(initialUrl: initialUrl, select: true)
            if initialUrl != nil {
                agentActivity = "Agent opening tab \(newId)..."
                await waitForNavigation(timeoutSec: 12.0)
                await waitForDomSettle()
                var snap = await extractSnapshot()
                snap["activeTabId"] = newId
                snap["tabs"] = serializedTabsPayload()
                return snap
            }
            return [
                "ok": true,
                "activeTabId": newId,
                "tabs": serializedTabsPayload(),
                "note": "Opened new tab \(newId).",
            ]

        case "switch_tab":
            guard let tabId = data["tabId"] as? String, !tabId.isEmpty else {
                return ["ok": false, "error": "switch_tab requires 'tabId'."]
            }
            guard switchTab(id: tabId) else {
                return ["ok": false, "error": "Unknown tabId '\(tabId)'. Use list_tabs to see open tabs."]
            }
            var snap = await extractSnapshot()
            snap["activeTabId"] = activeTabId
            snap["tabs"] = serializedTabsPayload()
            return snap

        case "close_tab":
            let targetId = (data["tabId"] as? String) ?? activeTabId
            guard closeTab(id: targetId) else {
                return ["ok": false, "error": "Unknown tabId '\(targetId)'."]
            }
            return [
                "ok": true,
                "activeTabId": activeTabId,
                "tabs": serializedTabsPayload(),
                "note": "Closed tab \(targetId).",
            ]

        case "console_logs":
            let levelFilter = ((data["level"] as? String) ?? "all").lowercased()
            let shouldClear = (data["clear"] as? Bool) ?? false
            let filtered = activeTabState.consoleLogs.filter { entry in
                switch levelFilter {
                case "error": return entry.level == "error" || entry.level == "network"
                case "warn": return entry.level == "warn" || entry.level == "error" || entry.level == "network"
                case "log": return entry.level == "log"
                default: return true
                }
            }
            let payload: [[String: Any]] = filtered.map { entry in
                var obj: [String: Any] = [
                    "level": entry.level,
                    "message": entry.message,
                    "timestamp": entry.timestamp,
                ]
                if let src = entry.source { obj["source"] = src }
                return obj
            }
            if shouldClear {
                clearActiveConsole()
            }
            return [
                "ok": true,
                "url": webView.url?.absoluteString ?? "",
                "title": webView.title ?? "",
                "activeTabId": activeTabId,
                "consoleLogs": payload,
            ]

        case "open":
            guard let rawUrl = data["url"] as? String,
                  let url = URL(string: rawUrl),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "http" || scheme == "https" else {
                return ["ok": false, "error": "Invalid or disallowed URL. Only http:// and https:// are permitted."]
            }
            agentActivity = "Agent opening \(url.host ?? rawUrl)..."
            lastError = nil
            urlInput = url.absoluteString
            webView.load(URLRequest(url: url))
            await waitForNavigation(timeoutSec: 12.0)
            await waitForDomSettle()
            if let err = lastError {
                return ["ok": false, "error": err, "url": rawUrl]
            }
            var snap = await extractSnapshot()
            snap["activeTabId"] = activeTabId
            return snap

        case "snapshot":
            agentActivity = "Agent inspecting page DOM..."
            var snap = await extractSnapshot()
            snap["activeTabId"] = activeTabId
            return snap

        case "get_url":
            return [
                "ok": true,
                "url": webView.url?.absoluteString ?? "",
                "title": webView.title ?? "",
                "activeTabId": activeTabId,
            ]

        case "back":
            if webView.canGoBack {
                webView.goBack()
                await waitForNavigation(timeoutSec: 6.0)
                await waitForDomSettle()
            }
            return await extractSnapshot()

        case "forward":
            if webView.canGoForward {
                webView.goForward()
                await waitForNavigation(timeoutSec: 6.0)
                await waitForDomSettle()
            }
            return await extractSnapshot()

        case "reload":
            webView.reload()
            await waitForNavigation(timeoutSec: 10.0)
            await waitForDomSettle()
            return await extractSnapshot()

        case "wait":
            let ms = min(10_000, max(100, (data["ms"] as? Int) ?? 1000))
            try? await Task.sleep(nanoseconds: UInt64(ms) * 1_000_000)
            return await extractSnapshot()

        case "scroll":
            let direction = (data["direction"] as? String) ?? "down"
            let amount = (data["amount"] as? Int) ?? 600
            let js: String
            switch direction {
            case "up": js = "window.scrollBy(0, -\(amount));"
            case "top": js = "window.scrollTo(0, 0);"
            case "bottom": js = "window.scrollTo(0, document.body.scrollHeight);"
            default: js = "window.scrollBy(0, \(amount));"
            }
            _ = try? await webView.evaluateJavaScript(js)
            await waitForDomSettle()
            return await extractSnapshot()

        case "click":
            let ref = data["ref"] as? String
            let selector = data["selector"] as? String
            guard (ref != nil && !ref!.isEmpty) || (selector != nil && !selector!.isEmpty) else {
                return ["ok": false, "error": "click requires either 'ref' (e.g. 'e1') or 'selector'."]
            }
            agentActivity = "Agent clicking \(ref ?? selector ?? "element")..."
            let clickRes = await performClick(ref: ref, selector: selector)
            if let err = clickRes {
                return ["ok": false, "error": err]
            }
            if isLoading {
                await waitForNavigation(timeoutSec: 8.0)
            }
            await waitForDomSettle()
            return await extractSnapshot()

        case "type":
            let ref = data["ref"] as? String
            let selector = data["selector"] as? String
            let text = (data["text"] as? String) ?? ""
            let submit = (data["submit"] as? Bool) ?? false
            guard (ref != nil && !ref!.isEmpty) || (selector != nil && !selector!.isEmpty) else {
                return ["ok": false, "error": "type requires either 'ref' (e.g. 'e2') or 'selector'."]
            }
            agentActivity = "Agent typing into \(ref ?? selector ?? "input")..."
            let typeErr = await performType(ref: ref, selector: selector, text: text, submit: submit)
            if let err = typeErr {
                return ["ok": false, "error": err]
            }
            if submit && isLoading {
                await waitForNavigation(timeoutSec: 8.0)
            }
            await waitForDomSettle()
            return await extractSnapshot()

        case "screenshot":
            agentActivity = "Agent capturing visual screenshot..."
            guard let shot = await captureVisionSnapshot() else {
                return ["ok": false, "error": "Could not capture browser screenshot (is a page loaded?)."]
            }
            let fileName = "anvil-browser-\(Int(Date().timeIntervalSince1970)).png"
            let tmpPath = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(fileName)
            do {
                try shot.pngData.write(to: tmpPath)
                trackTempFile(tmpPath)
                return [
                    "ok": true,
                    "url": webView.url?.absoluteString ?? "",
                    "title": webView.title ?? "",
                    "activeTabId": activeTabId,
                    "screenshotPath": tmpPath.path,
                    "screenshotBase64": shot.base64,
                    "screenshotMediaType": shot.mediaType,
                    "note": "Captured visible browser viewport (\(shot.pngData.count / 1024) KB PNG; multimodal vision image attached).",
                ]
            } catch {
                return ["ok": false, "error": "Failed to save screenshot: \(error.localizedDescription)"]
            }

        default:
            return ["ok": false, "error": "Unsupported browser action: \(action)"]
        }
    }

    func extractSnapshot() async -> [String: Any] {
        let js = """
        (() => {
          const isVisible = (el) => {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) return false;
            const style = window.getComputedStyle(el);
            return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
          };
          const nodes = Array.from(document.querySelectorAll(
            'a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="textbox"], [contenteditable="true"]'
          ));
          const elements = [];
          let counter = 1;
          for (const el of nodes) {
            if (!isVisible(el)) continue;
            const ref = 'e' + (counter++);
            el.setAttribute('data-anvil-ref', ref);
            const tag = el.tagName.toLowerCase();
            const label = (el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
            elements.push({
              ref,
              tag,
              role: el.getAttribute('role') || undefined,
              text: label || undefined,
              href: tag === 'a' ? (el.getAttribute('href') || undefined) : undefined,
              inputType: tag === 'input' ? (el.getAttribute('type') || 'text') : undefined,
              placeholder: el.getAttribute('placeholder') || undefined,
              value: (tag === 'input' || tag === 'textarea' || tag === 'select') && el.getAttribute('type') !== 'password'
                ? String(el.value || '').slice(0, 80) || undefined
                : undefined
            });
            if (elements.length >= 80) break;
          }
          const rawText = (document.body ? document.body.innerText : '') || '';
          const text = rawText.replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 14000);
          return JSON.stringify({
            url: window.location.href,
            title: document.title || '',
            text,
            elements
          });
        })()
        """

        do {
            let result = try await webView.evaluateJavaScript(js)
            if let jsonStr = result as? String,
               let data = jsonStr.data(using: .utf8),
               let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                var out = parsed
                out["ok"] = true
                return out
            }
        } catch {
            return [
                "ok": true,
                "url": webView.url?.absoluteString ?? "",
                "title": webView.title ?? "",
                "text": "",
                "note": "Page loaded, but DOM inspection returned: \(error.localizedDescription)",
            ]
        }
        return [
            "ok": true,
            "url": webView.url?.absoluteString ?? "",
            "title": webView.title ?? "",
            "text": "",
        ]
    }

    private func performClick(ref: String?, selector: String?) async -> String? {
        let query: String
        let badgeLabel: String
        if let ref, !ref.isEmpty {
            query = "[data-anvil-ref=\(jsStringLiteral(ref))]"
            badgeLabel = "Anvil clicked \(ref)"
        } else {
            query = selector ?? ""
            badgeLabel = "Anvil clicked element"
        }
        let js = """
        (() => {
          const el = document.querySelector(\(jsStringLiteral(query)));
          if (!el) return 'Element not found: ' + \(jsStringLiteral(query));
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          \(Self.highlightOverlayHelperJs)
          __anvilHighlight(el, \(jsStringLiteral(badgeLabel)));
          el.focus?.();
          el.click();
          return '';
        })()
        """
        do {
            let res = try await webView.evaluateJavaScript(js) as? String
            return (res?.isEmpty == false) ? res : nil
        } catch {
            return error.localizedDescription
        }
    }

    private func performType(ref: String?, selector: String?, text: String, submit: Bool) async -> String? {
        let query: String
        let badgeLabel: String
        if let ref, !ref.isEmpty {
            query = "[data-anvil-ref=\(jsStringLiteral(ref))]"
            badgeLabel = "Anvil typed into \(ref)"
        } else {
            query = selector ?? ""
            badgeLabel = "Anvil typed text"
        }
        let js = """
        (() => {
          const el = document.querySelector(\(jsStringLiteral(query)));
          if (!el) return 'Element not found: ' + \(jsStringLiteral(query));
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          \(Self.highlightOverlayHelperJs)
          __anvilHighlight(el, \(jsStringLiteral(badgeLabel)));
          el.focus();
          const val = \(jsStringLiteral(text));
          const tag = el.tagName.toLowerCase();
          if (tag === 'input' || tag === 'textarea') {
            const proto = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } else if (el.isContentEditable) {
            el.textContent = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
          if (\(submit ? "true" : "false")) {
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
            el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
            if (el.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();
          }
          return '';
        })()
        """
        do {
            let res = try await webView.evaluateJavaScript(js) as? String
            return (res?.isEmpty == false) ? res : nil
        } catch {
            return error.localizedDescription
        }
    }

    private func jsStringLiteral(_ str: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [str]),
           let arr = String(data: data, encoding: .utf8),
           arr.count >= 2 {
            return String(arr.dropFirst().dropLast())
        }
        return "\"\""
    }

    // MARK: - Injected JavaScript Helpers

    private static let highlightOverlayHelperJs = """
    const __anvilHighlight = (target, label) => {
      try {
        const rect = target.getBoundingClientRect();
        const box = document.createElement('div');
        box.style.cssText = [
          'position:fixed',
          'left:' + Math.max(0, rect.left - 3) + 'px',
          'top:' + Math.max(0, rect.top - 3) + 'px',
          'width:' + Math.max(12, rect.width + 6) + 'px',
          'height:' + Math.max(12, rect.height + 6) + 'px',
          'border:2px solid #007AFF',
          'border-radius:6px',
          'background:rgba(0,122,255,0.14)',
          'box-shadow:0 0 0 3px rgba(0,122,255,0.22)',
          'pointer-events:none',
          'z-index:2147483647',
          'transition:opacity 0.35s ease-out'
        ].join(';');
        const pill = document.createElement('div');
        pill.textContent = label;
        pill.style.cssText = [
          'position:absolute',
          'left:0',
          'top:' + (rect.top > 26 ? '-24px' : (rect.height + 8) + 'px'),
          'background:#007AFF',
          'color:#fff',
          'font:600 11px -apple-system,BlinkMacSystemFont,sans-serif',
          'padding:2px 7px',
          'border-radius:999px',
          'white-space:nowrap',
          'box-shadow:0 2px 6px rgba(0,0,0,0.22)'
        ].join(';');
        box.appendChild(pill);
        document.documentElement.appendChild(box);
        setTimeout(() => { box.style.opacity = '0'; }, 850);
        setTimeout(() => { box.remove(); }, 1250);
      } catch (_) {}
    };
    """

    private static let consoleCaptureScript = """
    (() => {
      if (window.__anvilConsoleHooked) return;
      window.__anvilConsoleHooked = true;
      const send = (level, message, source) => {
        try {
          window.webkit?.messageHandlers?.anvilBrowserConsole?.postMessage({
            level,
            message: String(message ?? '').slice(0, 1200),
            source: source ? String(source).slice(0, 200) : undefined,
            timestamp: Date.now()
          });
        } catch (_) {}
      };
      const fmtArgs = (args) => Array.from(args).map((a) => {
        if (typeof a === 'string') return a;
        if (a instanceof Error) return a.stack || a.message;
        try { return JSON.stringify(a); } catch (_) { return String(a); }
      }).join(' ');

      for (const lvl of ['log', 'warn', 'error']) {
        const orig = console[lvl];
        if (typeof orig === 'function') {
          console[lvl] = function(...args) {
            send(lvl, fmtArgs(args));
            return orig.apply(this, args);
          };
        }
      }

      window.addEventListener('error', (ev) => {
        const src = ev.filename ? (ev.filename + ':' + ev.lineno) : undefined;
        send('error', ev.message || 'Uncaught script error', src);
      });

      window.addEventListener('unhandledrejection', (ev) => {
        const reason = ev.reason instanceof Error ? (ev.reason.stack || ev.reason.message) : String(ev.reason);
        send('error', 'Unhandled promise rejection: ' + reason);
      });

      const origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = async function(input, init) {
          const url = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
          const method = (init && init.method) || (typeof input === 'object' && input && input.method) || 'GET';
          try {
            const resp = await origFetch.apply(this, arguments);
            if (resp && resp.status >= 400) {
              send('network', method.toUpperCase() + ' ' + url + ' -> HTTP ' + resp.status, 'fetch');
            }
            return resp;
          } catch (err) {
            send('network', method.toUpperCase() + ' ' + url + ' failed: ' + (err && err.message ? err.message : String(err)), 'fetch');
            throw err;
          }
        };
      }

      const OrigXHR = window.XMLHttpRequest;
      if (OrigXHR) {
        const open = OrigXHR.prototype.open;
        const sendXhr = OrigXHR.prototype.send;
        OrigXHR.prototype.open = function(method, url) {
          this.__anvilMethod = method;
          this.__anvilUrl = url;
          return open.apply(this, arguments);
        };
        OrigXHR.prototype.send = function() {
          this.addEventListener('loadend', () => {
            if (this.status >= 400 || this.status === 0) {
              send('network', String(this.__anvilMethod || 'GET').toUpperCase() + ' ' + String(this.__anvilUrl || '') + ' -> HTTP ' + this.status, 'xhr');
            }
          });
          return sendXhr.apply(this, arguments);
        };
      }
    })();
    """
}

// MARK: - Multi-Tab WebView Host Container

private final class WebViewHostContainer: NSView {
    private weak var hostedWebView: WKWebView?

    func display(_ webView: WKWebView) {
        guard hostedWebView !== webView else { return }
        subviews.forEach { $0.removeFromSuperview() }
        webView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: trailingAnchor),
            webView.topAnchor.constraint(equalTo: topAnchor),
            webView.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
        hostedWebView = webView
    }
}

private struct AnvilWebViewRepresentable: NSViewRepresentable {
    let webView: WKWebView

    func makeNSView(context: Context) -> WebViewHostContainer {
        let container = WebViewHostContainer()
        container.display(webView)
        return container
    }

    func updateNSView(_ nsView: WebViewHostContainer, context: Context) {
        nsView.display(webView)
    }
}

// MARK: - Embedded Browser SwiftUI Panel

struct EmbeddedBrowserView: View {
    @ObservedObject var client: AnvilClient
    @ObservedObject var browser: BrowserController
    @State private var statusBanner: String? = nil
    @State private var showConsoleDrawer: Bool = false
    @State private var consoleFilter: String = "all" // "all" | "error" | "warn"
    @State private var hoveredCloseTabId: String? = nil

    private var filteredConsoleLogs: [BrowserConsoleEntryItem] {
        switch consoleFilter {
        case "error":
            return browser.activeConsoleLogs.filter { $0.level == "error" || $0.level == "network" }
        case "warn":
            return browser.activeConsoleLogs.filter { $0.level == "warn" || $0.level == "error" || $0.level == "network" }
        default:
            return browser.activeConsoleLogs
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Multi-tab strip
            HStack(spacing: 4) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        ForEach(browser.tabs) { tab in
                            let isActive = tab.id == browser.activeTabId
                            let canClose = browser.tabs.count > 1 || !tab.url.isEmpty || tab.isLoading
                            let isCloseHovered = hoveredCloseTabId == tab.id

                            HStack(spacing: 4) {
                                Button {
                                    browser.switchTab(id: tab.id)
                                } label: {
                                    HStack(spacing: 5) {
                                        if tab.isLoading {
                                            ProgressView()
                                                .controlSize(.mini)
                                                .scaleEffect(0.65)
                                                .frame(width: 10, height: 10)
                                        } else {
                                            Circle()
                                                .fill(tab.errorCount > 0 ? Color.red : (isActive ? Color.accentColor : Color.secondary.opacity(0.45)))
                                                .frame(width: 6, height: 6)
                                        }
                                        Text(tab.displayTitle)
                                            .font(.caption2)
                                            .fontWeight(isActive ? .semibold : .regular)
                                            .foregroundStyle(isActive ? Color(nsColor: .labelColor) : Color.secondary)
                                            .lineLimit(1)
                                            .frame(maxWidth: 110, alignment: .leading)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if canClose {
                                    Button {
                                        browser.closeTab(id: tab.id)
                                    } label: {
                                        Image(systemName: "xmark")
                                            .font(.system(size: 8, weight: .semibold))
                                            .foregroundStyle(isCloseHovered ? Color(nsColor: .labelColor) : Color.secondary)
                                            .frame(width: 16, height: 16)
                                            .background(
                                                Circle()
                                                    .fill(isCloseHovered ? Color.primary.opacity(0.12) : Color.clear)
                                            )
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Close \(tab.displayTitle)")
                                    .help("Close tab")
                                    .onHover { hovering in
                                        hoveredCloseTabId = hovering ? tab.id : (hoveredCloseTabId == tab.id ? nil : hoveredCloseTabId)
                                    }
                                }
                            }
                            .padding(.leading, 8)
                            .padding(.trailing, canClose ? 4 : 8)
                            .padding(.vertical, 3)
                            .background(isActive ? Color.accentColor.opacity(0.14) : Color.secondary.opacity(0.08))
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                            .overlay(
                                RoundedRectangle(cornerRadius: 6)
                                    .stroke(isActive ? Color.accentColor.opacity(0.45) : Color.clear, lineWidth: 1)
                            )
                            .contextMenu {
                                if canClose {
                                    Button("Close Tab") {
                                        browser.closeTab(id: tab.id)
                                    }
                                }
                                if browser.tabs.count > 1 {
                                    Button("Close Other Tabs") {
                                        browser.closeOtherTabs(keeping: tab.id)
                                    }
                                }
                                if browser.tabs.count > 1 || !browser.currentUrl.isEmpty {
                                    Divider()
                                    Button("Close All Tabs", role: .destructive) {
                                        browser.closeAllTabs()
                                    }
                                }
                            }
                        }
                    }
                }

                Button {
                    browser.createTab(initialUrl: nil, select: true)
                } label: {
                    Image(systemName: "plus")
                        .font(.caption2)
                        .padding(4)
                }
                .buttonStyle(.borderless)
                .help("Open new browser tab")

                if browser.tabs.count > 1 {
                    Button {
                        browser.closeAllTabs()
                    } label: {
                        Image(systemName: "xmark.circle")
                            .font(.caption2)
                            .foregroundStyle(Color.secondary)
                            .padding(4)
                    }
                    .buttonStyle(.borderless)
                    .help("Close all browser tabs")
                }
            }
            .padding(.horizontal, 8)
            .padding(.top, 6)
            .padding(.bottom, 4)
            .background(Color(nsColor: .controlBackgroundColor).opacity(0.6))

            Divider()

            // Browser navigation & URL bar
            HStack(spacing: 6) {
                Button { browser.goBack() } label: {
                    Image(systemName: "chevron.left")
                }
                .buttonStyle(.borderless)
                .disabled(!browser.canGoBack)
                .help("Back")

                Button { browser.goForward() } label: {
                    Image(systemName: "chevron.right")
                }
                .buttonStyle(.borderless)
                .disabled(!browser.canGoForward)
                .help("Forward")

                Button { browser.reloadOrStop() } label: {
                    Image(systemName: browser.isLoading ? "xmark" : "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .help(browser.isLoading ? "Stop" : "Reload")

                TextField("Enter URL or search… (e.g. localhost:3000)", text: $browser.urlInput)
                    .textFieldStyle(.plain)
                    .font(.caption.monospaced())
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6)
                            .stroke(Color.secondary.opacity(0.24), lineWidth: 1)
                    )
                    .onSubmit {
                        browser.navigateUserInput(browser.urlInput)
                    }

                Button { browser.openInSafari() } label: {
                    Image(systemName: "safari")
                }
                .buttonStyle(.borderless)
                .disabled(browser.currentUrl.isEmpty)
                .help("Open current page in Safari")
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 7)

            if browser.isLoading {
                ProgressView(value: browser.estimatedProgress)
                    .progressViewStyle(.linear)
                    .controlSize(.mini)
            }

            // Agent activity, manual takeover, console drawer & attach controls
            HStack(spacing: 8) {
                if let activity = browser.agentActivity {
                    HStack(spacing: 5) {
                        ProgressView()
                            .controlSize(.mini)
                        Text(activity)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(Color.accentColor)
                            .lineLimit(1)
                    }
                } else {
                    Toggle(isOn: $browser.manualTakeover) {
                        Label(
                            browser.manualTakeover ? "Manual Control" : "Agent Ready",
                            systemImage: browser.manualTakeover ? "hand.raised.fill" : "sparkles"
                        )
                        .font(.caption2)
                        .foregroundStyle(browser.manualTakeover ? Color.orange : Color.secondary)
                    }
                    .toggleStyle(.button)
                    .controlSize(.mini)
                    .help("Pause agent browser control while you sign in or interact manually")
                }

                Spacer()

                Button {
                    withAnimation(.easeInOut(duration: 0.14)) {
                        showConsoleDrawer.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "terminal")
                            .font(.caption2)
                        if browser.activeErrorCount > 0 {
                            Text("\(browser.activeErrorCount)")
                                .font(.system(size: 10, weight: .bold, design: .monospaced))
                                .padding(.horizontal, 4)
                                .padding(.vertical, 1)
                                .background(Color.red.opacity(0.18))
                                .foregroundStyle(Color.red)
                                .clipShape(Capsule())
                        }
                    }
                    .foregroundStyle(showConsoleDrawer ? Color.accentColor : Color.secondary)
                }
                .buttonStyle(.borderless)
                .help("Toggle captured console & network errors (\(browser.activeConsoleLogs.count) entries)")

                Button {
                    attachCurrentScreenshot()
                } label: {
                    Image(systemName: "camera")
                        .font(.caption)
                }
                .buttonStyle(.borderless)
                .disabled(browser.currentUrl.isEmpty)
                .help("Capture screenshot and attach to chat composer")

                Button {
                    attachCurrentPageText()
                } label: {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.caption)
                }
                .buttonStyle(.borderless)
                .disabled(browser.currentUrl.isEmpty)
                .help("Attach current page text & URL to chat composer")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Color(nsColor: .controlBackgroundColor))

            if let err = browser.lastError {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption2)
                        .foregroundStyle(Color.red)
                    Text(err)
                        .font(.caption2)
                        .foregroundStyle(Color.red)
                        .lineLimit(2)
                    Spacer()
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Color.red.opacity(0.08))
            } else if let note = statusBanner {
                HStack {
                    Text(note)
                        .font(.caption2)
                        .foregroundStyle(Color.green)
                    Spacer()
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
            }

            Divider()

            if browser.currentUrl.isEmpty && !browser.isLoading {
                VStack(spacing: 12) {
                    Spacer()
                    Image(systemName: "safari")
                        .font(.system(size: 34))
                        .foregroundStyle(Color.accentColor.opacity(0.75))
                    Text("Live Agent Browser")
                        .font(.headline)
                    Text("Type a URL above (like localhost:3000) or ask Anvil to open, inspect, click, screenshot, or debug console errors.")
                        .font(.caption)
                        .foregroundStyle(Color.secondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 250)

                    HStack(spacing: 8) {
                        Button("localhost:3000") {
                            browser.navigateUserInput("http://localhost:3000")
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)

                        Button("DuckDuckGo") {
                            browser.navigateUserInput("https://duckduckgo.com")
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    Spacer()
                }
                .padding()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                AnvilWebViewRepresentable(webView: browser.webView)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }

            // Collapsible fixed-height console & network error drawer
            if showConsoleDrawer {
                Divider()
                VStack(spacing: 0) {
                    HStack(spacing: 6) {
                        Label("Console", systemImage: "terminal")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Color.secondary)
                        Picker("", selection: $consoleFilter) {
                            Text("All").tag("all")
                            Text("Errors").tag("error")
                            Text("Warn+").tag("warn")
                        }
                        .pickerStyle(.segmented)
                        .controlSize(.mini)
                        .frame(width: 145)
                        Spacer()
                        Button("Attach") {
                            attachConsoleLogs()
                        }
                        .buttonStyle(.borderless)
                        .font(.caption2)
                        .disabled(filteredConsoleLogs.isEmpty)
                        .help("Attach console logs to chat composer")
                        Button("Clear") {
                            browser.clearActiveConsole()
                        }
                        .buttonStyle(.borderless)
                        .font(.caption2)
                        .disabled(browser.activeConsoleLogs.isEmpty)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Color(nsColor: .controlBackgroundColor))

                    Divider()

                    if filteredConsoleLogs.isEmpty {
                        Text("No console or network messages captured on this tab.")
                            .font(.caption2)
                            .foregroundStyle(Color.secondary)
                            .frame(maxWidth: .infinity, minHeight: 54)
                    } else {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 3) {
                                ForEach(filteredConsoleLogs) { entry in
                                    HStack(alignment: .top, spacing: 6) {
                                        Text(entry.level.uppercased())
                                            .font(.system(size: 9, weight: .bold, design: .monospaced))
                                            .foregroundStyle(consoleLevelColor(entry.level))
                                            .frame(width: 52, alignment: .leading)
                                        Text(entry.message)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(consoleLevelColor(entry.level))
                                            .textSelection(.enabled)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 2)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                        .frame(maxHeight: 150)
                        .background(Color(nsColor: .textBackgroundColor))
                    }
                }
            }
        }
    }

    private func consoleLevelColor(_ level: String) -> Color {
        switch level {
        case "error", "network": return Color.red
        case "warn": return Color.orange
        default: return Color.secondary
        }
    }

    private func attachCurrentScreenshot() {
        Task {
            guard let png = await browser.capturePngData() else { return }
            let fileName = "browser-screenshot-\(Int(Date().timeIntervalSince1970)).png"
            let url = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(fileName)
            try? png.write(to: url)
            browser.trackTempFile(url)
            client.addAttachment(from: url)
            statusBanner = "Attached browser screenshot to composer."
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            statusBanner = nil
        }
    }

    private func attachCurrentPageText() {
        Task {
            let snap = await browser.extractSnapshot()
            let title = (snap["title"] as? String) ?? "Web Page"
            let urlStr = (snap["url"] as? String) ?? browser.currentUrl
            let body = (snap["text"] as? String) ?? ""
            let combined = "Title: \(title)\nURL: \(urlStr)\n\n\(body)"
            let fileName = "browser-page-\(Int(Date().timeIntervalSince1970)).txt"
            let fileUrl = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(fileName)
            try? combined.write(to: fileUrl, atomically: true, encoding: .utf8)
            browser.trackTempFile(fileUrl)
            client.addAttachment(from: fileUrl)
            statusBanner = "Attached page text to composer."
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            statusBanner = nil
        }
    }

    private func attachConsoleLogs() {
        let lines = filteredConsoleLogs.map { "[\($0.level.uppercased())] \($0.message)" }
        guard !lines.isEmpty else { return }
        let payload = "Browser Console Logs (\(browser.currentUrl)):\n\n" + lines.joined(separator: "\n")
        let fileName = "browser-console-\(Int(Date().timeIntervalSince1970)).txt"
        let fileUrl = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(fileName)
        try? payload.write(to: fileUrl, atomically: true, encoding: .utf8)
        browser.trackTempFile(fileUrl)
        client.addAttachment(from: fileUrl)
        statusBanner = "Attached \(lines.count) console log(s) to composer."
        Task {
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            statusBanner = nil
        }
    }
}
