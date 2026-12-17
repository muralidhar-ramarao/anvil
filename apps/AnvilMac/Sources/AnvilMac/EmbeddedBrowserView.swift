import AppKit
import SwiftUI
import WebKit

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

    let webView: WKWebView
    private var navigationWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var progressObservation: NSKeyValueObservation?
    private var urlObservation: NSKeyValueObservation?
    private var titleObservation: NSKeyValueObservation?
    private var tempFilesCreated: [URL] = []

    deinit {
        for file in tempFilesCreated {
            try? FileManager.default.removeItem(at: file)
        }
    }

    private static let isolatedStoreId = UUID(uuidString: "A4F2B7C1-5D89-4E3A-9B12-7F6E5D4C3B2A")!

    override init() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = WKWebsiteDataStore(forIdentifier: Self.isolatedStoreId)
        config.preferences.isElementFullscreenEnabled = true
        self.webView = WKWebView(frame: .zero, configuration: config)
        super.init()

        self.webView.navigationDelegate = self
        self.webView.uiDelegate = self
        self.webView.allowsBackForwardNavigationGestures = true
        self.webView.customUserAgent =
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15"

        progressObservation = webView.observe(\.estimatedProgress, options: [.new]) { [weak self] wv, _ in
            Task { @MainActor [weak self] in
                self?.estimatedProgress = wv.estimatedProgress
            }
        }
        urlObservation = webView.observe(\.url, options: [.new]) { [weak self] wv, _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let str = wv.url?.absoluteString ?? ""
                self.currentUrl = str
                if !str.isEmpty {
                    self.urlInput = str
                }
                self.canGoBack = wv.canGoBack
                self.canGoForward = wv.canGoForward
            }
        }
        titleObservation = webView.observe(\.title, options: [.new]) { [weak self] wv, _ in
            Task { @MainActor [weak self] in
                self?.pageTitle = wv.title ?? ""
            }
        }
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

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        isLoading = true
        lastError = nil
        canGoBack = webView.canGoBack
        canGoForward = webView.canGoForward
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoading = false
        currentUrl = webView.url?.absoluteString ?? ""
        if !currentUrl.isEmpty { urlInput = currentUrl }
        pageTitle = webView.title ?? ""
        canGoBack = webView.canGoBack
        canGoForward = webView.canGoForward
        resumeNavigationWaiters()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        isLoading = false
        let nsErr = error as NSError
        if nsErr.code != NSURLErrorCancelled {
            lastError = error.localizedDescription
        }
        resumeNavigationWaiters()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        isLoading = false
        let nsErr = error as NSError
        if nsErr.code != NSURLErrorCancelled {
            lastError = error.localizedDescription
        }
        resumeNavigationWaiters()
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // Open target="_blank" links right inside the embedded browser
        if navigationAction.targetFrame == nil, let url = navigationAction.request.url {
            webView.load(URLRequest(url: url))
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
        // Wait for two animation frames so SPA state updates (React/Vue/Svelte) flush deterministically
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

    func executeRpcCommand(_ data: [String: Any]) async -> [String: Any] {
        let action = (data["action"] as? String) ?? ""

        if manualTakeover && action != "get_url" && action != "snapshot" {
            return [
                "ok": false,
                "error": "User has enabled Manual Control in the embedded browser. Wait for the user to hand back control before interacting.",
            ]
        }

        agentActivity = "Agent: \(action)..."
        defer { agentActivity = nil }

        switch action {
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
            return await extractSnapshot()

        case "snapshot":
            agentActivity = "Agent inspecting page DOM..."
            return await extractSnapshot()

        case "get_url":
            return [
                "ok": true,
                "url": webView.url?.absoluteString ?? "",
                "title": webView.title ?? "",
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
            guard let png = await capturePngData() else {
                return ["ok": false, "error": "Could not capture browser screenshot (is a page loaded?)."]
            }
            let fileName = "anvil-browser-\(Int(Date().timeIntervalSince1970)).png"
            let tmpPath = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(fileName)
            do {
                try png.write(to: tmpPath)
                trackTempFile(tmpPath)
                return [
                    "ok": true,
                    "url": webView.url?.absoluteString ?? "",
                    "title": webView.title ?? "",
                    "screenshotPath": tmpPath.path,
                    "note": "Captured visible browser viewport PNG (\(png.count / 1024) KB).",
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
        if let ref, !ref.isEmpty {
            query = "[data-anvil-ref=\(jsStringLiteral(ref))]"
        } else {
            query = selector ?? ""
        }
        let js = """
        (() => {
          const el = document.querySelector(\(jsStringLiteral(query)));
          if (!el) return 'Element not found: ' + \(jsStringLiteral(query));
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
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
        if let ref, !ref.isEmpty {
            query = "[data-anvil-ref=\(jsStringLiteral(ref))]"
        } else {
            query = selector ?? ""
        }
        let js = """
        (() => {
          const el = document.querySelector(\(jsStringLiteral(query)));
          if (!el) return 'Element not found: ' + \(jsStringLiteral(query));
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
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
}

// MARK: - SwiftUI NSViewRepresentable Wrapper & Embedded Browser Panel

private struct AnvilWebViewRepresentable: NSViewRepresentable {
    let webView: WKWebView

    func makeNSView(context: Context) -> WKWebView {
        webView
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}
}

struct EmbeddedBrowserView: View {
    @ObservedObject var client: AnvilClient
    @ObservedObject var browser: BrowserController
    @State private var statusBanner: String? = nil

    var body: some View {
        VStack(spacing: 0) {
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

            // Agent activity / manual takeover control bar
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
                    Text("Type a URL above (like localhost:3000) or ask Anvil to inspect a web page. You can watch live and toggle Manual Control anytime for logins.")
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
        }
    }

    private func attachCurrentScreenshot() {
        Task {
            guard let png = await browser.capturePngData() else { return }
            let fileName = "browser-screenshot-\(Int(Date().timeIntervalSince1970)).png"
            let url = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent(fileName)
            try? png.write(to: url)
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
            client.addAttachment(from: fileUrl)
            statusBanner = "Attached page text to composer."
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            statusBanner = nil
        }
    }
}
