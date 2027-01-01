import Foundation
import AppKit

private struct SendableJsonPacket: @unchecked Sendable {
    let dict: [String: Any]
}

/// Frames NDJSON lines and parses JSON off the main thread so large session payloads
/// never block SwiftUI rendering or perform O(N^2) buffer scans on `@MainActor`.
private final class StdioJsonFramer: @unchecked Sendable {
    private let lock = NSLock()
    private var buffer = Data()

    func appendAndDecode(_ chunk: Data) -> [SendableJsonPacket] {
        lock.lock()
        defer { lock.unlock() }
        buffer.append(chunk)
        var packets: [SendableJsonPacket] = []
        var searchStart = buffer.startIndex
        while let newlineIdx = buffer[searchStart...].firstIndex(of: 0x0A) {
            if newlineIdx > searchStart {
                let lineData = buffer[searchStart..<newlineIdx]
                if let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any] {
                    packets.append(SendableJsonPacket(dict: obj))
                }
            }
            searchStart = buffer.index(after: newlineIdx)
        }
        if searchStart > buffer.startIndex {
            buffer.removeSubrange(buffer.startIndex..<searchStart)
        }
        return packets
    }

    func reset() {
        lock.lock()
        buffer.removeAll(keepingCapacity: false)
        lock.unlock()
    }
}

@MainActor
final class AnvilClient: ObservableObject {
    static let supportedProtocolVersion = 1
    private static let maxFeedItems = 250
    private static let savedProjectsKey = "anvil.savedProjects.v1"
    private static let maxImageBytes = 8 * 1024 * 1024
    private static let maxTextBytes = 200 * 1024

    @Published var rpcProtocolVersion: Int = 1
    @Published var rpcCapabilities: Set<String> = []
    @Published var projects: [ProjectItem] = []
    @Published var workspacePath: String
    @Published var workspaceTrusted: Bool = false
    @Published var gitBranch: String? = nil
    @Published var sessionId: String = ""
    @Published var activeModel: String = "anthropic/claude-sonnet-4-5"
    @Published var defaultModel: String = "anthropic/claude-sonnet-4-5"
    @Published var modelRoles: [String: String] = [:]
    @Published var fallbackModels: [String] = []
    @Published var effortLevel: EffortLevel = .medium
    @Published var activeMode: String = "build"
    @Published var modes: [ModeSummary] = [
        ModeSummary(name: "build", badge: "BUILD", description: "Full coding execution mode", readOnly: false),
        ModeSummary(name: "plan", badge: "PLAN", description: "Read-only architect mode", readOnly: true),
        ModeSummary(name: "explore", badge: "EXPLORE", description: "Fast read-only research mode", readOnly: true),
    ]
    @Published var activeAgent: String = "default"
    @Published var agents: [AgentSummary] = [
        AgentSummary(name: "default", badge: "DEFAULT", description: "ReAct loop engineer", readOnly: false),
    ]
    @Published var agentsDetailed: [AgentDetail] = []
    @Published var builtinTools: [String] = [
        "read", "hash_edit", "edit", "write", "bash", "glob", "grep", "ls", "webfetch", "web_search", "browser", "subagent", "todo_read", "todo_write",
    ]
    let browserController = BrowserController()
    @Published var yolo: Bool = false
    @Published var verifyToolResponses: Bool = true
    @Published var nativeRustActive: Bool = false
    @Published var nativeFeatures: [String] = []
    @Published var mcpServers: [McpServerSummary] = []
    @Published var providers: [ProviderAuthInfo] = []
    @Published var plugins: [PluginInfo] = []
    @Published var skills: [SkillItem] = []
    @Published var slashCommands: [SlashCommandItem] = [
        SlashCommandItem(name: "help", usage: "/help", description: "Show all commands and keybindings", source: "builtin"),
        SlashCommandItem(name: "context", usage: "/context", description: "Visualize context window breakdown", source: "builtin"),
        SlashCommandItem(name: "compact", usage: "/compact [focus]", description: "Compact conversation context", source: "builtin"),
        SlashCommandItem(name: "clear", usage: "/clear", description: "Clear conversation context and start fresh (/clear screen for display only)", source: "builtin"),
        SlashCommandItem(name: "status", usage: "/status", description: "Show full session, model, MCP, and token status", source: "builtin"),
        SlashCommandItem(name: "model", usage: "/model [provider/model]", description: "Switch active model", source: "builtin"),
        SlashCommandItem(name: "mode", usage: "/mode [build|plan|explore]", description: "Switch execution mode", source: "builtin"),
        SlashCommandItem(name: "agent", usage: "/agent [default|<custom>]", description: "Switch active agent profile", source: "builtin"),
        SlashCommandItem(name: "skills", usage: "/skills", description: "List available portable SKILL.md skills", source: "builtin"),
        SlashCommandItem(name: "mcp", usage: "/mcp [reload|resources|prompts]", description: "Inspect or reload MCP servers", source: "builtin"),
        SlashCommandItem(name: "diff", usage: "/diff", description: "Show git status and diff stat", source: "builtin"),
        SlashCommandItem(name: "undo", usage: "/undo", description: "Revert file edits from the last turn checkpoint", source: "builtin"),
        SlashCommandItem(name: "redo", usage: "/redo", description: "Reapply undone file edits", source: "builtin"),
        SlashCommandItem(name: "new", usage: "/new", description: "Start a fresh session", source: "builtin"),
    ]
    @Published var sessions: [SessionItem] = []
    @Published var runningSessionIds: Set<String> = []
    @Published var permissionWaitingSessionIds: Set<String> = []
    @Published var pendingPermissionsBySession: [String: PermissionPrompt] = [:]
    @Published var discoveredModels: [DiscoveredModel] = []
    @Published var contextStats: ContextStats = ContextStats()
    @Published var usageStats: UsageStats = UsageStats()
    /// Isolated `@Observable` live-stream store so 60–100 Hz token deltas only redraw `LiveStreamView`.
    let streamState = LiveStreamState()

    // Right Inspector & Settings window shared state
    @Published var rightPanelVisible: Bool = UserDefaults.standard.bool(forKey: "anvil.rightPanelVisible.v1") {
        didSet {
            UserDefaults.standard.set(rightPanelVisible, forKey: "anvil.rightPanelVisible.v1")
        }
    }
    @Published var rightPanelTab: RightPanelTab = .files
    @Published var selectedSettingsTab: SettingsTab = .providers
    @Published var pendingComposerInsertion: String? = nil
    @Published var workspaceFilesVersion: Int = 0
    @Published var providerAuthNotice: String? = nil
    @Published var authStorageLabel: String = "AES-256-GCM Encrypted Vault • macOS Keychain"
    @Published var authStorageEncrypted: Bool = true
    @Published var appUpdateInstalledOnDisk: Bool = false
    @Published var modelHealthStatus: String = "unknown" // "unknown" | "checking" | "ready" | "unauthenticated" | "not_found" | "unreachable" | "error"
    @Published var modelHealthMessage: String = ""
    @Published var modelHealthLatencyMs: Int? = nil
    @Published var latencySummary: LatencySummary = LatencySummary()

    private var launchBundleMtime: Date? = nil
    private var updateWatchTimer: Timer? = nil
    private var pendingImmediateMessage: QueuedMessage? = nil

    @Published var entries: [ChatEntry] = []
    @Published var taskSteps: [TaskStepItem] = []
    @Published var pendingAttachments: [ComposerAttachment] = []
    @Published var queuedMessages: [QueuedMessage] = []
    @Published var isConnected: Bool = false
    @Published var isBusy: Bool = false
    @Published var statusActivity: String? = nil
    @Published var connectionError: String? = nil

    /// Pending permission prompt for the currently viewed session only (isolated per session).
    var pendingPermission: PermissionPrompt? {
        pendingPermissionsBySession[sessionId]
    }

    private var process: Process?
    private var stdinPipe: Pipe?
    private var stdoutPipe: Pipe?
    private var stderrPipe: Pipe?
    private var stderrBuffer: String = ""
    private var stdoutFramer = StdioJsonFramer()
    private var reqCounter = 0
    private var connectionGeneration = 0
    private var pendingMethods: [String: String] = [:]
    private var responseCallbacks: [String: ([String: Any]) -> Void] = [:]
    private var sessionEntriesCache: [String: [ChatEntry]] = [:]
    private var sessionEntriesCacheOrder: [String] = []
    private static let maxCachedSessionTranscripts = 16

    init(workspacePath: String = FileManager.default.homeDirectoryForCurrentUser.path) {
        let normalized = Self.normalizePath(workspacePath)
        self.workspacePath = normalized
        self.projects = Self.loadSavedProjects()
        if let first = self.projects.first, FileManager.default.fileExists(atPath: first.path) {
            self.workspacePath = first.path
        } else {
            ensureProjectTracked(normalized)
        }
        startBundleUpdateWatcher()
    }

    deinit {
        updateWatchTimer?.invalidate()
    }

    // MARK: - In-App Update Detection & Relaunch

    private func startBundleUpdateWatcher() {
        guard Bundle.main.bundleURL.pathExtension == "app",
              let execURL = Bundle.main.executableURL else { return }
        launchBundleMtime = Self.fileModificationDate(execURL.path)
        updateWatchTimer = Timer.scheduledTimer(withTimeInterval: 15.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, let initial = self.launchBundleMtime else { return }
                let current = Self.fileModificationDate(execURL.path)
                if let current, abs(current.timeIntervalSince(initial)) > 1.0 {
                    self.appUpdateInstalledOnDisk = true
                }
            }
        }
    }

    private static func fileModificationDate(_ path: String) -> Date? {
        (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date
    }

    func relaunchApp() {
        let bundlePath = Bundle.main.bundleURL.path
        disconnect()
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        proc.arguments = ["-c", "sleep 0.4; /usr/bin/open -n \"$1\"", "_", bundlePath]
        try? proc.run()
        NSApp.terminate(nil)
    }

    // MARK: - Project Management

    func selectProject(_ project: ProjectItem) {
        let normalized = Self.normalizePath(project.path)
        guard FileManager.default.fileExists(atPath: normalized) else {
            connectionError = "Project folder no longer exists: \(project.displayPath)"
            return
        }
        if normalized == workspacePath && isConnected {
            return
        }
        entries.removeAll()
        pendingAttachments.removeAll()
        queuedMessages.removeAll()
        pendingImmediateMessage = nil
        gitBranch = nil
        sessions = []
        mcpServers = []
        sessionId = ""
        connect(to: normalized)
    }

    func addProjectFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Add Project"
        if panel.runModal() == .OK, let url = panel.url {
            let normalized = Self.normalizePath(url.path)
            ensureProjectTracked(normalized)
            entries.removeAll()
            pendingAttachments.removeAll()
            gitBranch = nil
            sessions = []
            mcpServers = []
            sessionId = ""
            connect(to: normalized)
        }
    }

    func chooseWorkspaceFolder() {
        addProjectFolder()
    }

    func removeProject(_ project: ProjectItem) {
        guard projects.count > 1 else { return }
        projects.removeAll { $0.path == project.path }
        saveProjects()
        if project.path == workspacePath, let next = projects.first {
            selectProject(next)
        }
    }

    func revealProjectInFinder(_ project: ProjectItem) {
        NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: project.path)
    }

    private func ensureProjectTracked(_ rawPath: String) {
        let normalized = Self.normalizePath(rawPath)
        if !projects.contains(where: { $0.path == normalized }) {
            projects.insert(ProjectItem(path: normalized), at: 0)
            saveProjects()
        }
    }

    private func saveProjects() {
        if let data = try? JSONEncoder().encode(projects) {
            UserDefaults.standard.set(data, forKey: Self.savedProjectsKey)
        }
    }

    private static func loadSavedProjects() -> [ProjectItem] {
        guard let data = UserDefaults.standard.data(forKey: savedProjectsKey),
              let decoded = try? JSONDecoder().decode([ProjectItem].self, from: data) else {
            return []
        }
        let fm = FileManager.default
        return decoded.filter { fm.fileExists(atPath: $0.path) }
    }

    private static func normalizePath(_ path: String) -> String {
        let standardized = URL(fileURLWithPath: path).standardizedFileURL.path
        if standardized.count > 1 && standardized.hasSuffix("/") {
            return String(standardized.dropLast())
        }
        return standardized
    }

    // MARK: - Process & RPC Lifecycle

    func connect(to directory: String? = nil) {
        if let dir = directory {
            let normalized = Self.normalizePath(dir)
            self.workspacePath = normalized
            ensureProjectTracked(normalized)
        }
        disconnect()
        connectionGeneration += 1
        let generation = connectionGeneration
        connectionError = nil
        stderrBuffer = ""
        statusActivity = "Starting Anvil engine..."

        guard let launch = AnvilExecutableLocator.resolve() else {
            connectionError = "Could not locate `anvil` or `node dist/cli.js`. Run `./setup.sh` in your anvil folder first."
            statusActivity = nil
            return
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: launch.executable)
        proc.arguments = launch.arguments + ["rpc", "--cwd", workspacePath, "--lazy-session"]
        proc.currentDirectoryURL = URL(fileURLWithPath: workspacePath)

        var env = ProcessInfo.processInfo.environment
        env["PATH"] = AnvilExecutableLocator.buildEnrichedPATH(
            launchExecutable: launch.executable,
            baseEnvironment: env
        )
        proc.environment = env

        let inPipe = Pipe()
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardInput = inPipe
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        self.process = proc
        self.stdinPipe = inPipe
        self.stdoutPipe = outPipe
        self.stderrPipe = errPipe

        let framer = StdioJsonFramer()
        self.stdoutFramer = framer

        outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            let packets = framer.appendAndDecode(data)
            guard !packets.isEmpty else { return }
            Task { @MainActor [weak self] in
                guard let self, self.connectionGeneration == generation, self.process === proc else { return }
                for packet in packets {
                    self.handlePacket(packet.dict)
                }
            }
        }

        // Continuously drain stderr into bounded 8 KB buffer so child never deadlocks on full pipe
        errPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            let text = String(data: data, encoding: .utf8) ?? ""
            Task { @MainActor [weak self] in
                guard let self, self.connectionGeneration == generation, self.process === proc else { return }
                self.stderrBuffer = String((self.stderrBuffer + text).suffix(8192))
            }
        }

        proc.terminationHandler = { [weak self] p in
            Task { @MainActor [weak self] in
                guard let self, self.connectionGeneration == generation, self.process === p else { return }
                self.stdoutPipe?.fileHandleForReading.readabilityHandler = nil
                self.stderrPipe?.fileHandleForReading.readabilityHandler = nil
                self.process = nil
                self.stdinPipe = nil
                self.stdoutPipe = nil
                self.stderrPipe = nil
                self.isConnected = false
                self.isBusy = false
                self.statusActivity = nil
                if p.terminationStatus != 0 && self.connectionError == nil {
                    let errMsg = self.stderrBuffer.trimmingCharacters(in: .whitespacesAndNewlines)
                    self.connectionError = errMsg.isEmpty
                        ? "Anvil RPC exited with status \(p.terminationStatus)"
                        : errMsg
                }
            }
        }

        do {
            try proc.run()
            self.isConnected = true
        } catch {
            outPipe.fileHandleForReading.readabilityHandler = nil
            errPipe.fileHandleForReading.readabilityHandler = nil
            proc.terminationHandler = nil
            self.process = nil
            self.stdinPipe = nil
            self.stdoutPipe = nil
            self.stderrPipe = nil
            self.isConnected = false
            self.connectionError = "Failed to launch Anvil RPC: \(error.localizedDescription)"
            self.statusActivity = nil
        }
    }

    func disconnect() {
        connectionGeneration += 1
        stdoutPipe?.fileHandleForReading.readabilityHandler = nil
        stderrPipe?.fileHandleForReading.readabilityHandler = nil
        if let proc = process {
            proc.terminationHandler = nil
            if proc.isRunning {
                sendRpc(method: "shutdown")
                try? stdinPipe?.fileHandleForWriting.close()
                proc.terminate()
            }
        }
        process = nil
        stdinPipe = nil
        stdoutPipe = nil
        stderrPipe = nil
        stdoutFramer.reset()
        pendingMethods.removeAll()
        responseCallbacks.removeAll()
        sessionEntriesCache.removeAll()
        sessionEntriesCacheOrder.removeAll()
        stderrBuffer = ""
        isConnected = false
        isBusy = false
        statusActivity = nil
        runningSessionIds.removeAll()
        permissionWaitingSessionIds.removeAll()
        pendingPermissionsBySession.removeAll()
        streamState.reset()
        queuedMessages.removeAll()
        pendingImmediateMessage = nil
    }

    // MARK: - Attachments / Uploads

    func attachFiles() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = true
        panel.directoryURL = URL(fileURLWithPath: workspacePath)
        panel.prompt = "Attach"
        guard panel.runModal() == .OK else { return }

        for url in panel.urls {
            addAttachment(from: url)
        }
    }

    func addAttachment(from url: URL) {
        let ext = url.pathExtension.lowercased()
        let name = url.lastPathComponent
        let imageMime: [String: String] = [
            "png": "image/png",
            "jpg": "image/jpeg",
            "jpeg": "image/jpeg",
            "webp": "image/webp",
            "gif": "image/gif",
        ]

        guard let data = try? Data(contentsOf: url) else {
            appendEntry(ChatEntry(
                id: UUID().uuidString,
                kind: .notice(level: "warn"),
                text: "Could not read file: \(name)",
                timestamp: Date()
            ))
            return
        }

        if let mime = imageMime[ext] {
            if data.count > Self.maxImageBytes {
                appendEntry(ChatEntry(
                    id: UUID().uuidString,
                    kind: .notice(level: "warn"),
                    text: "Image \(name) exceeds 8 MB limit.",
                    timestamp: Date()
                ))
                return
            }
            let att = ComposerAttachment(
                id: UUID().uuidString,
                kind: .image,
                name: name,
                mediaType: mime,
                base64Data: data.base64EncodedString(),
                textContent: nil,
                sizeBytes: data.count
            )
            pendingAttachments.append(att)
            return
        }

        // Treat as text/code file
        if data.count > Self.maxTextBytes {
            appendEntry(ChatEntry(
                id: UUID().uuidString,
                kind: .notice(level: "warn"),
                text: "File \(name) exceeds 200 KB direct upload limit — reference it with @path inside the workspace instead.",
                timestamp: Date()
            ))
            return
        }

        guard let text = String(data: data, encoding: .utf8) else {
            appendEntry(ChatEntry(
                id: UUID().uuidString,
                kind: .notice(level: "warn"),
                text: "Unsupported binary file: \(name) (supported: PNG/JPEG/WebP/GIF images and UTF-8 text/code files).",
                timestamp: Date()
            ))
            return
        }

        let att = ComposerAttachment(
            id: UUID().uuidString,
            kind: .text,
            name: name,
            mediaType: "text/plain",
            base64Data: nil,
            textContent: text,
            sizeBytes: data.count
        )
        pendingAttachments.append(att)
    }

    func attachImageFromClipboard() {
        let pb = NSPasteboard.general
        guard let image = NSImage(pasteboard: pb),
              let tiff = image.tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: tiff),
              let pngData = bitmap.representation(using: .png, properties: [:]) else {
            appendEntry(ChatEntry(
                id: UUID().uuidString,
                kind: .notice(level: "warn"),
                text: "No image found on the clipboard.",
                timestamp: Date()
            ))
            return
        }
        if pngData.count > Self.maxImageBytes {
            appendEntry(ChatEntry(
                id: UUID().uuidString,
                kind: .notice(level: "warn"),
                text: "Clipboard image exceeds 8 MB limit.",
                timestamp: Date()
            ))
            return
        }
        let stamp = Int(Date().timeIntervalSince1970) % 100_000
        pendingAttachments.append(ComposerAttachment(
            id: UUID().uuidString,
            kind: .image,
            name: "clipboard-\(stamp).png",
            mediaType: "image/png",
            base64Data: pngData.base64EncodedString(),
            textContent: nil,
            sizeBytes: pngData.count
        ))
    }

    func removeAttachment(_ id: String) {
        pendingAttachments.removeAll { $0.id == id }
    }

    // MARK: - User Actions & Controls

    func sendUserInput(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isConnected, (!trimmed.isEmpty || !pendingAttachments.isEmpty) else { return }

        // Lightweight read-only slash commands can execute concurrently even while busy
        if trimmed.hasPrefix("/") && pendingAttachments.isEmpty {
            let lower = trimmed.lowercased()
            if lower.hasPrefix("/compact") {
                if isBusy {
                    enqueueMessage(text: trimmed, attachments: [])
                    return
                }
                statusActivity = "Compacting conversation..."
            } else if lower.hasPrefix("/reload") {
                statusActivity = "Reloading extensions..."
            } else if lower.hasPrefix("/mcp reload") {
                statusActivity = "Reloading MCP servers..."
            }
            sendRpc(method: "command", params: ["input": trimmed])
            return
        }

        let attached = pendingAttachments
        pendingAttachments.removeAll()

        if isBusy {
            enqueueMessage(text: trimmed, attachments: attached)
            return
        }

        dispatchPrompt(text: trimmed, attachments: attached)
    }

    func enqueueMessage(text: String, attachments: [ComposerAttachment] = []) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return }
        queuedMessages.append(QueuedMessage(
            id: UUID().uuidString,
            text: trimmed,
            attachments: attachments,
            createdAt: Date()
        ))
    }

    func updateQueuedMessage(id: String, text: String) {
        guard let idx = queuedMessages.firstIndex(where: { $0.id == id }) else { return }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty && queuedMessages[idx].attachments.isEmpty {
            queuedMessages.remove(at: idx)
        } else {
            queuedMessages[idx].text = trimmed
        }
    }

    func removeQueuedMessage(id: String) {
        queuedMessages.removeAll { $0.id == id }
    }

    func moveQueuedMessageUp(id: String) {
        guard let idx = queuedMessages.firstIndex(where: { $0.id == id }), idx > 0 else { return }
        queuedMessages.swapAt(idx, idx - 1)
    }

    func clearQueue() {
        queuedMessages.removeAll()
        pendingImmediateMessage = nil
    }

    func sendQueuedNow(id: String) {
        guard isConnected, let idx = queuedMessages.firstIndex(where: { $0.id == id }) else { return }
        let item = queuedMessages.remove(at: idx)
        if isBusy {
            pendingImmediateMessage = item
            statusActivity = "Interrupting current turn to send queued message..."
            abort()
        } else {
            dispatchQueuedItem(item)
        }
    }

    private func dispatchQueuedItem(_ item: QueuedMessage) {
        if item.text.hasPrefix("/") && item.attachments.isEmpty {
            sendUserInput(item.text)
        } else {
            dispatchPrompt(text: item.text, attachments: item.attachments)
        }
    }

    private func dispatchPrompt(text trimmed: String, attachments attached: [ComposerAttachment]) {
        let displayText = trimmed.isEmpty
            ? "Inspect attached file\(attached.count == 1 ? "" : "s")"
            : trimmed

        appendEntry(ChatEntry(
            id: UUID().uuidString,
            kind: .user(agent: activeAgent, attachments: attached.map(\.name)),
            text: displayText,
            timestamp: Date()
        ))
        isBusy = true
        if !sessionId.isEmpty {
            runningSessionIds.insert(sessionId)
        }
        streamState.beginTurn()

        var rpcAttachments: [[String: Any]] = []
        for att in attached {
            switch att.kind {
            case .image:
                if let b64 = att.base64Data {
                    rpcAttachments.append([
                        "kind": "image",
                        "name": att.name,
                        "mediaType": att.mediaType ?? "image/png",
                        "data": b64,
                    ])
                }
            case .text:
                if let content = att.textContent {
                    rpcAttachments.append([
                        "kind": "text",
                        "name": att.name,
                        "text": content,
                    ])
                }
            }
        }

        var params: [String: Any] = ["text": trimmed]
        if !rpcAttachments.isEmpty {
            params["attachments"] = rpcAttachments
        }
        sendRpc(method: "prompt", params: params)
    }

    func abort() {
        let targetId = sessionId
        pendingPermissionsBySession.removeValue(forKey: targetId)
        permissionWaitingSessionIds.remove(targetId)
        var params: [String: Any] = [:]
        if !targetId.isEmpty {
            params["sessionId"] = targetId
        }
        sendRpc(method: "abort", params: params)
    }

    func ping(completion: @escaping (Bool, Int?) -> Void) {
        guard isConnected else {
            completion(false, nil)
            return
        }
        sendRpc(method: "ping") { obj in
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any] {
                completion((res["pong"] as? Bool) ?? true, res["protocolVersion"] as? Int)
            } else {
                completion(false, nil)
            }
        }
    }

    func selectModel(_ spec: String) {
        guard isConnected else { return }
        statusActivity = "Switching model..."
        sendRpc(method: "set_model", params: ["model": spec]) { [weak self] obj in
            if (obj["ok"] as? Bool) == true {
                let isOllama = spec.hasPrefix("ollama/")
                self?.checkModelHealth(model: spec, warmUp: isOllama)
            }
        }
    }

    func checkModelHealth(model: String? = nil, warmUp: Bool = false) {
        guard isConnected else { return }
        modelHealthStatus = "checking"
        modelHealthMessage = warmUp ? "Warming up model..." : "Checking model availability..."
        var params: [String: Any] = ["warmUp": warmUp]
        if let model, !model.isEmpty {
            params["model"] = model
        }
        sendRpc(method: "check_model_health", params: params) { [weak self] obj in
            guard let self else { return }
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any] {
                let status = (res["status"] as? String) ?? "error"
                let message = (res["message"] as? String) ?? ""
                let healthOk = (res["ok"] as? Bool) ?? false
                let tierLocked = (res["tierLocked"] as? Bool) ?? false
                self.modelHealthStatus = status
                self.modelHealthMessage = message
                self.modelHealthLatencyMs = res["latencyMs"] as? Int

                if warmUp {
                    let chatText = (res["chatSummary"] as? String) ?? message
                    if !chatText.isEmpty {
                        self.appendEntry(ChatEntry(
                            id: UUID().uuidString,
                            kind: .notice(level: healthOk ? "info" : "warn"),
                            text: chatText,
                            timestamp: Date()
                        ))
                    }
                    if tierLocked || healthOk {
                        self.refreshModels()
                    }
                }
            } else {
                let errMsg = (obj["error"] as? String) ?? "Health check failed"
                self.modelHealthStatus = "error"
                self.modelHealthMessage = errMsg
                if warmUp {
                    self.appendEntry(ChatEntry(
                        id: UUID().uuidString,
                        kind: .notice(level: "warn"),
                        text: "Warm-up failed: \(errMsg)",
                        timestamp: Date()
                    ))
                }
            }
        }
    }

    func selectEffort(_ level: EffortLevel) {
        guard isConnected else { return }
        effortLevel = level
        sendRpc(method: "set_effort", params: ["effort": level.rawValue])
    }

    func selectMode(_ mode: String) {
        guard isConnected, mode != activeMode else { return }
        activeMode = mode
        sendRpc(method: "set_mode", params: ["mode": mode])
    }

    func selectAgent(_ name: String) {
        guard isConnected, name != activeAgent else { return }
        activeAgent = name
        sendRpc(method: "set_agent", params: ["agent": name])
    }

    func setYolo(_ enabled: Bool) {
        guard isConnected else { return }
        yolo = enabled
        sendRpc(method: "set_yolo", params: ["enabled": enabled])
    }

    func setVerifyToolResponses(_ enabled: Bool) {
        guard isConnected else { return }
        verifyToolResponses = enabled
        sendRpc(method: "set_verify", params: ["enabled": enabled])
    }

    private func cacheEntries(_ items: [ChatEntry], for sid: String) {
        guard !sid.isEmpty else { return }
        sessionEntriesCache[sid] = items
        sessionEntriesCacheOrder.removeAll { $0 == sid }
        sessionEntriesCacheOrder.append(sid)
        while sessionEntriesCacheOrder.count > Self.maxCachedSessionTranscripts {
            let evicted = sessionEntriesCacheOrder.removeFirst()
            sessionEntriesCache.removeValue(forKey: evicted)
        }
    }

    func switchSession(_ sessionId: String?, overrideModel: String? = nil) {
        guard isConnected else { return }
        // Preserve current transcript in cache so switching back is instantaneous (0ms)
        if !self.sessionId.isEmpty {
            cacheEntries(entries, for: self.sessionId)
        }
        pendingAttachments.removeAll()
        queuedMessages.removeAll()
        pendingImmediateMessage = nil
        streamState.reset()
        if let sid = sessionId {
            self.sessionId = sid
            self.isBusy = runningSessionIds.contains(sid)
        } else {
            self.isBusy = false
        }
        var params: [String: Any] = [:]
        if let sid = sessionId {
            params["sessionId"] = sid
            // Optimistically display cached transcript immediately while RPC confirms latest state
            if self.sessionId != sid {
                self.sessionId = sid
            }
            if let cached = sessionEntriesCache[sid] {
                entries = cached
            } else {
                entries.removeAll()
            }
        } else {
            entries.removeAll()
        }
        if let overrideModel, !overrideModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            params["overrideModel"] = overrideModel
        }
        sendRpc(method: "switch_session", params: params)
    }

    func openRightPanel(_ tab: RightPanelTab) {
        rightPanelTab = tab
        rightPanelVisible = true
    }

    func toggleRightPanel() {
        rightPanelVisible.toggle()
    }

    func insertIntoComposer(_ text: String) {
        pendingComposerInsertion = text
    }

    // MARK: - v0.5 Providers, Models, Plugins & Skills

    func refreshProviders() {
        guard isConnected else { return }
        sendRpc(method: "get_providers") { [weak self] obj in
            if let ok = obj["ok"] as? Bool, ok,
               let res = obj["result"] as? [String: Any] {
                if let raw = res["providers"] as? [[String: Any]] {
                    self?.parseProviders(raw)
                }
                if let storage = res["authStorage"] as? [String: Any] {
                    self?.parseAuthStorage(storage)
                }
            }
        }
    }

    func startProviderSafariAuth(
        providerId: String,
        clientId: String? = nil,
        clientSecret: String? = nil,
        completion: @escaping (Result<ProviderAuthFlowStart, Error>) -> Void
    ) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        var params: [String: Any] = ["providerId": providerId]
        if let clientId, !clientId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            params["clientId"] = clientId.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let clientSecret, !clientSecret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            params["clientSecret"] = clientSecret.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        sendRpc(method: "start_provider_auth", params: params) { obj in
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any],
               let flowId = res["flowId"] as? String,
               let authUrl = res["authUrl"] as? String {
                let start = ProviderAuthFlowStart(
                    flowId: flowId,
                    providerId: (res["providerId"] as? String) ?? providerId,
                    mode: (res["mode"] as? String) ?? "guided_api_key",
                    authUrl: authUrl,
                    userCode: res["userCode"] as? String,
                    message: (res["message"] as? String) ?? ""
                )
                if let url = URL(string: authUrl) {
                    NSWorkspace.shared.open(url)
                }
                completion(.success(start))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to start provider authorization"
                completion(.failure(NSError(domain: "Anvil", code: 10, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func cancelProviderAuth(flowId: String? = nil) {
        guard isConnected else { return }
        var params: [String: Any] = [:]
        if let flowId { params["flowId"] = flowId }
        sendRpc(method: "cancel_provider_auth", params: params)
    }

    func setProviderApiKey(
        providerId: String,
        apiKey: String,
        accountLabel: String? = nil,
        verify: Bool = true,
        completion: @escaping (Result<ProviderTestResult?, Error>) -> Void
    ) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        var params: [String: Any] = [
            "providerId": providerId,
            "apiKey": apiKey,
            "verify": verify,
        ]
        if let accountLabel, !accountLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            params["accountLabel"] = accountLabel
        }
        sendRpc(method: "set_provider_key", params: params) { [weak self] obj in
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any] {
                if let raw = res["providers"] as? [[String: Any]] {
                    self?.parseProviders(raw)
                }
                self?.refreshModels()
                var testRes: ProviderTestResult? = nil
                if let tr = res["testResult"] as? [String: Any] {
                    testRes = ProviderTestResult(
                        ok: (tr["ok"] as? Bool) ?? false,
                        latencyMs: (tr["latencyMs"] as? Int) ?? 0,
                        modelCount: tr["modelCount"] as? Int,
                        error: tr["error"] as? String
                    )
                }
                completion(.success(testRes))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to save provider key"
                completion(.failure(NSError(domain: "Anvil", code: 11, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func logoutProvider(_ providerId: String, completion: (() -> Void)? = nil) {
        guard isConnected else { return }
        sendRpc(method: "logout_provider", params: ["providerId": providerId]) { [weak self] obj in
            if let res = obj["result"] as? [String: Any],
               let raw = res["providers"] as? [[String: Any]] {
                self?.parseProviders(raw)
            }
            self?.refreshModels()
            completion?()
        }
    }

    func testProvider(_ providerId: String, completion: @escaping (ProviderTestResult) -> Void) {
        guard isConnected else {
            completion(ProviderTestResult(ok: false, latencyMs: 0, modelCount: nil, error: "Not connected to Anvil RPC."))
            return
        }
        sendRpc(method: "test_provider", params: ["providerId": providerId]) { obj in
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any] {
                completion(ProviderTestResult(
                    ok: (res["ok"] as? Bool) ?? false,
                    latencyMs: (res["latencyMs"] as? Int) ?? 0,
                    modelCount: res["modelCount"] as? Int,
                    error: res["error"] as? String
                ))
            } else {
                completion(ProviderTestResult(
                    ok: false,
                    latencyMs: 0,
                    modelCount: nil,
                    error: (obj["error"] as? String) ?? "Connection test failed"
                ))
            }
        }
    }

    func saveProviderConfig(
        providerId: String,
        name: String? = nil,
        api: String? = nil,
        baseUrl: String? = nil,
        defaultModel: String? = nil,
        enabled: Bool? = nil,
        customModels: [String: [String: Any]]? = nil,
        completion: ((Result<Void, Error>) -> Void)? = nil
    ) {
        guard isConnected else {
            completion?(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        var params: [String: Any] = ["providerId": providerId]
        if let name { params["name"] = name }
        if let api { params["api"] = api }
        if let baseUrl { params["baseUrl"] = baseUrl }
        if let defaultModel { params["defaultModel"] = defaultModel }
        if let enabled { params["enabled"] = enabled }
        if let customModels { params["customModels"] = customModels }
        sendRpc(method: "save_provider_config", params: params) { [weak self] obj in
            if let ok = obj["ok"] as? Bool, ok {
                if let res = obj["result"] as? [String: Any],
                   let raw = res["providers"] as? [[String: Any]] {
                    self?.parseProviders(raw)
                }
                self?.refreshModels()
                completion?(.success(()))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to save provider settings"
                completion?(.failure(NSError(domain: "Anvil", code: 12, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func deleteCustomProvider(_ providerId: String, completion: ((Result<Void, Error>) -> Void)? = nil) {
        guard isConnected else { return }
        sendRpc(method: "delete_custom_provider", params: ["providerId": providerId]) { [weak self] obj in
            if let ok = obj["ok"] as? Bool, ok {
                if let res = obj["result"] as? [String: Any],
                   let raw = res["providers"] as? [[String: Any]] {
                    self?.parseProviders(raw)
                }
                self?.refreshModels()
                completion?(.success(()))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to delete provider"
                completion?(.failure(NSError(domain: "Anvil", code: 13, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func saveModelsConfig(
        defaultModel: String?,
        roles: [String: String]?,
        fallbacks: [String]?,
        completion: ((Result<Void, Error>) -> Void)? = nil
    ) {
        guard isConnected else {
            completion?(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        var params: [String: Any] = [:]
        if let defaultModel, !defaultModel.isEmpty { params["defaultModel"] = defaultModel }
        if let roles { params["roles"] = roles }
        if let fallbacks { params["fallbacks"] = fallbacks }
        sendRpc(method: "save_models_config", params: params) { obj in
            if let ok = obj["ok"] as? Bool, ok {
                completion?(.success(()))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to save model config"
                completion?(.failure(NSError(domain: "Anvil", code: 14, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func setPluginEnabled(_ name: String, enabled: Bool) {
        guard isConnected else { return }
        sendRpc(method: "set_plugin_enabled", params: ["name": name, "enabled": enabled])
    }

    func installPlugin(from sourcePath: String, scope: ConfigScope, completion: @escaping (Result<String, Error>) -> Void) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        sendRpc(method: "install_plugin", params: ["sourcePath": sourcePath, "scope": scope.rawValue]) { obj in
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any] {
                completion(.success((res["filePath"] as? String) ?? ""))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to install plugin"
                completion(.failure(NSError(domain: "Anvil", code: 15, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func createPlugin(name: String, scope: ConfigScope, completion: @escaping (Result<String, Error>) -> Void) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        sendRpc(method: "create_plugin", params: ["name": name, "scope": scope.rawValue]) { obj in
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any] {
                completion(.success((res["filePath"] as? String) ?? ""))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to create plugin"
                completion(.failure(NSError(domain: "Anvil", code: 16, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func deletePlugin(filePath: String) {
        guard isConnected else { return }
        sendRpc(method: "delete_plugin", params: ["filePath": filePath])
    }

    func reloadPlugins() {
        guard isConnected else { return }
        sendRpc(method: "reload_plugins")
    }

    func trustCurrentWorkspace(completion: ((Bool) -> Void)? = nil) {
        guard isConnected else {
            completion?(false)
            return
        }
        sendRpc(method: "trust_workspace") { obj in
            completion?((obj["ok"] as? Bool) == true)
        }
    }

    func saveSkill(
        name: String,
        slug: String? = nil,
        description: String,
        instructions: String,
        tags: [String],
        scope: ConfigScope,
        completion: @escaping (Result<Void, Error>) -> Void
    ) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        var params: [String: Any] = [
            "name": name,
            "description": description,
            "instructions": instructions,
            "tags": tags,
            "scope": scope.rawValue,
        ]
        if let slug, !slug.isEmpty { params["slug"] = slug }
        sendRpc(method: "save_skill", params: params) { obj in
            if let ok = obj["ok"] as? Bool, ok {
                completion(.success(()))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to save skill"
                completion(.failure(NSError(domain: "Anvil", code: 17, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func importSkill(markdown: String, fallbackName: String? = nil, scope: ConfigScope, completion: @escaping (Result<Void, Error>) -> Void) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        var params: [String: Any] = ["markdown": markdown, "scope": scope.rawValue]
        if let fallbackName, !fallbackName.isEmpty { params["fallbackName"] = fallbackName }
        sendRpc(method: "import_skill", params: params) { obj in
            if let ok = obj["ok"] as? Bool, ok {
                completion(.success(()))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to import skill"
                completion(.failure(NSError(domain: "Anvil", code: 18, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func exportSkill(slug: String, completion: @escaping (Result<String, Error>) -> Void) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        sendRpc(method: "export_skill", params: ["slug": slug]) { obj in
            if let ok = obj["ok"] as? Bool, ok,
               let res = obj["result"] as? [String: Any],
               let md = res["markdown"] as? String {
                completion(.success(md))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to export skill"
                completion(.failure(NSError(domain: "Anvil", code: 19, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func deleteSkill(slug: String, scope: ConfigScope) {
        guard isConnected else { return }
        sendRpc(method: "delete_skill", params: ["slug": slug, "scope": scope.rawValue])
    }

    func setSkillEnabled(slug: String, enabled: Bool) {
        guard isConnected else { return }
        sendRpc(method: "set_skill_enabled", params: ["slug": slug, "enabled": enabled])
    }

    func deleteSession(_ sessionId: String) {
        guard isConnected else { return }
        sessionEntriesCache.removeValue(forKey: sessionId)
        sessionEntriesCacheOrder.removeAll { $0 == sessionId }
        sendRpc(method: "delete_session", params: ["sessionId": sessionId])
    }

    func rewindToMessage(_ messageId: String, includeMessage: Bool? = nil, restoreFiles: Bool = false) {
        guard isConnected, !isBusy else { return }
        var params: [String: Any] = [
            "messageId": messageId,
            "restoreFiles": restoreFiles,
        ]
        if let includeMessage {
            params["includeMessage"] = includeMessage
        }
        sendRpc(method: "rewind_session", params: params) { [weak self] obj in
            guard let self else { return }
            guard let ok = obj["ok"] as? Bool, ok,
                  let res = obj["result"] as? [String: Any] else { return }
            if let restoredPrompt = res["restoredPrompt"] as? String, !restoredPrompt.isEmpty {
                self.pendingComposerInsertion = restoredPrompt
            }
            let restored = (res["restoredFiles"] as? [String]) ?? []
            let deleted = (res["deletedFiles"] as? [String]) ?? []
            if !restored.isEmpty || !deleted.isEmpty {
                self.workspaceFilesVersion += 1
                var summaryParts: [String] = []
                if !restored.isEmpty { summaryParts.append("restored \(restored.count) file\(restored.count == 1 ? "" : "s")") }
                if !deleted.isEmpty { summaryParts.append("removed \(deleted.count) created file\(deleted.count == 1 ? "" : "s")") }
                self.appendEntry(ChatEntry(
                    id: UUID().uuidString,
                    kind: .notice(level: "info"),
                    text: "Rewound conversation & \(summaryParts.joined(separator: ", ")).",
                    timestamp: Date()
                ))
            }
        }
    }

    func clearScreen() {
        entries.removeAll()
    }

    func refreshModels() {
        guard isConnected else { return }
        sendRpc(method: "list_models", params: ["live": true])
    }

    func reloadMcp() {
        guard isConnected else { return }
        statusActivity = "Reloading MCP servers..."
        sendRpc(method: "reload_mcp")
    }

    func toggleMcpServer(_ server: McpServerSummary) {
        setMcpServerEnabled(server.name, enabled: server.status != "connected")
    }

    // MARK: - v0.4.0 Agent & MCP Management

    func saveAgent(
        profile: [String: Any],
        scope: ConfigScope,
        completion: @escaping (Result<Void, Error>) -> Void
    ) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        sendRpc(method: "save_agent", params: ["profile": profile, "scope": scope.rawValue]) { obj in
            if let ok = obj["ok"] as? Bool, ok {
                completion(.success(()))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to save agent"
                completion(.failure(NSError(domain: "Anvil", code: 2, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func deleteAgent(_ name: String, completion: ((Result<Void, Error>) -> Void)? = nil) {
        guard isConnected else { return }
        sendRpc(method: "delete_agent", params: ["name": name]) { obj in
            if let ok = obj["ok"] as? Bool, ok {
                completion?(.success(()))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to delete agent"
                completion?(.failure(NSError(domain: "Anvil", code: 2, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func setAgentEnabled(_ name: String, enabled: Bool) {
        guard isConnected else { return }
        sendRpc(method: "set_agent_enabled", params: ["name": name, "enabled": enabled])
    }

    func parseMcpJson(
        _ json: String,
        name: String?,
        completion: @escaping (Result<([String], [String]), Error>) -> Void
    ) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        var params: [String: Any] = ["json": json]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            params["name"] = name
        }
        sendRpc(method: "parse_mcp_json", params: params) { obj in
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any] {
                let names = (res["serverNames"] as? [String]) ?? []
                let warnings = (res["secretWarnings"] as? [String]) ?? []
                completion(.success((names, warnings)))
            } else {
                let err = (obj["error"] as? String) ?? "Invalid MCP JSON"
                completion(.failure(NSError(domain: "Anvil", code: 3, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func testMcp(
        json: String? = nil,
        name: String? = nil,
        server: String? = nil,
        completion: @escaping (Result<([McpTestOutcome], [String]), Error>) -> Void
    ) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        var params: [String: Any] = [:]
        if let json { params["json"] = json }
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { params["name"] = name }
        if let server { params["server"] = server }

        sendRpc(method: "test_mcp", params: params) { obj in
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any] {
                let rawOutcomes = (res["outcomes"] as? [[String: Any]]) ?? []
                let outcomes: [McpTestOutcome] = rawOutcomes.compactMap { o in
                    guard let sName = o["name"] as? String else { return nil }
                    let rawTools = (o["tools"] as? [[String: Any]]) ?? []
                    let tools: [McpTestedTool] = rawTools.compactMap { t in
                        guard let tName = t["name"] as? String else { return nil }
                        return McpTestedTool(
                            name: tName,
                            description: (t["description"] as? String) ?? "",
                            parametersSummary: (t["parametersSummary"] as? String) ?? ""
                        )
                    }
                    return McpTestOutcome(
                        name: sName,
                        ok: (o["ok"] as? Bool) ?? false,
                        durationMs: (o["durationMs"] as? Int) ?? 0,
                        error: o["error"] as? String,
                        tools: tools,
                        resourcesCount: (o["resourcesCount"] as? Int) ?? 0,
                        promptsCount: (o["promptsCount"] as? Int) ?? 0
                    )
                }
                let warnings = (res["secretWarnings"] as? [String]) ?? []
                completion(.success((outcomes, warnings)))
            } else {
                let err = (obj["error"] as? String) ?? "MCP test failed"
                completion(.failure(NSError(domain: "Anvil", code: 4, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func saveMcp(
        json: String,
        name: String?,
        scope: ConfigScope,
        trustWorkspace: Bool = false,
        completion: @escaping (Result<[String], Error>) -> Void
    ) {
        guard isConnected else {
            completion(.failure(NSError(domain: "Anvil", code: 1, userInfo: [NSLocalizedDescriptionKey: "Not connected to Anvil RPC."])))
            return
        }
        var params: [String: Any] = [
            "json": json,
            "scope": scope.rawValue,
            "trustWorkspace": trustWorkspace,
        ]
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            params["name"] = name
        }
        statusActivity = "Saving & connecting MCP server..."
        sendRpc(method: "save_mcp", params: params) { obj in
            if let ok = obj["ok"] as? Bool, ok, let res = obj["result"] as? [String: Any] {
                let saved = (res["saved"] as? [String]) ?? []
                completion(.success(saved))
            } else {
                let err = (obj["error"] as? String) ?? "Failed to save MCP config"
                completion(.failure(NSError(domain: "Anvil", code: 5, userInfo: [NSLocalizedDescriptionKey: err])))
            }
        }
    }

    func deleteMcpServer(_ name: String, scope: ConfigScope? = nil) {
        guard isConnected else { return }
        var params: [String: Any] = ["server": name]
        if let scope { params["scope"] = scope.rawValue }
        sendRpc(method: "delete_mcp", params: params)
    }

    func setMcpServerEnabled(_ name: String, enabled: Bool) {
        guard isConnected else { return }
        statusActivity = enabled ? "Connecting MCP '\(name)'..." : "Disconnecting MCP '\(name)'..."
        sendRpc(method: "set_mcp_enabled", params: [
            "server": name,
            "enabled": enabled,
        ])
    }

    func setMcpToolEnabled(server: String, tool: String, enabled: Bool) {
        guard isConnected else { return }
        sendRpc(method: "set_mcp_tool_enabled", params: [
            "server": server,
            "tool": tool,
            "enabled": enabled,
        ])
    }

    func respondPermission(allowed: Bool, scope: String = "once", pattern: String? = nil, feedback: String? = nil) {
        guard let req = pendingPermission else { return }
        pendingPermissionsBySession.removeValue(forKey: req.sessionId)
        permissionWaitingSessionIds.remove(req.sessionId)
        var decision: [String: Any] = ["allowed": allowed, "scope": scope]
        if let pattern { decision["pattern"] = pattern }
        if let feedback { decision["feedback"] = feedback }
        sendRpc(method: "permission_response", params: [
            "requestId": req.requestId,
            "decision": decision,
        ])
    }

    // MARK: - RPC Wire Protocol

    private func sendRpc(
        method: String,
        params: [String: Any] = [:],
        completion: (([String: Any]) -> Void)? = nil
    ) {
        guard isConnected,
              let proc = process,
              proc.isRunning,
              let stdin = stdinPipe?.fileHandleForWriting else {
            completion?(["ok": false, "error": "Not connected to Anvil RPC"])
            return
        }
        reqCounter += 1
        let reqId = "mac_\(reqCounter)"
        pendingMethods[reqId] = method
        if let completion {
            responseCallbacks[reqId] = completion
        }
        let payload: [String: Any] = [
            "id": reqId,
            "method": method,
            "params": params,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              var line = String(data: data, encoding: .utf8) else {
            pendingMethods.removeValue(forKey: reqId)
            responseCallbacks.removeValue(forKey: reqId)
            return
        }
        line.append("\n")
        if let bytes = line.data(using: .utf8) {
            do {
                try stdin.write(contentsOf: bytes)
            } catch {
                pendingMethods.removeValue(forKey: reqId)
                let cb = responseCallbacks.removeValue(forKey: reqId)
                cb?(["ok": false, "error": error.localizedDescription])
                if method != "shutdown" {
                    self.isConnected = false
                    self.connectionError = "Lost connection to Anvil RPC (\(error.localizedDescription)). Click Reconnect."
                }
            }
        }
    }

    private func handlePacket(_ obj: [String: Any]) {
        let packetType = obj["type"] as? String ?? ""

        if packetType == "response" {
            statusActivity = nil
            let reqId = obj["id"] as? String
            let method = reqId.flatMap { pendingMethods.removeValue(forKey: $0) }
            let callback = reqId.flatMap { responseCallbacks.removeValue(forKey: $0) }
            let shouldHydrate = (method == "switch_session" || method == "delete_session")

            if let ok = obj["ok"] as? Bool, !ok {
                let errorCode = obj["errorCode"] as? String
                if method == "prompt" && errorCode != "BUSY" {
                    isBusy = false
                }
                if let callback {
                    callback(obj)
                } else {
                    let rawErr = obj["error"] as? String ?? "RPC error"
                    let formatted: String
                    if let code = errorCode, !rawErr.contains(code) {
                        formatted = "[\(code)] \(rawErr)"
                    } else {
                        formatted = rawErr
                    }
                    appendEntry(ChatEntry(id: UUID().uuidString, kind: .notice(level: "error"), text: formatted, timestamp: Date()))
                }
                return
            }
            if let res = obj["result"] as? [String: Any] {
                let actionStr = res["action"] as? String
                let hydrateNow = shouldHydrate || actionStr == "hydrate_session"
                if actionStr == "clear" {
                    entries.removeAll()
                    if !sessionId.isEmpty {
                        sessionEntriesCache.removeValue(forKey: sessionId)
                    }
                    taskSteps.removeAll()
                    queuedMessages.removeAll()
                    pendingImmediateMessage = nil
                    streamState.reset()
                }
                if let snap = res["snapshot"] as? [String: Any] {
                    applySnapshot(snap, hydrateMessages: hydrateNow)
                } else if method != "get_messages", res["sessionId"] != nil {
                    applySnapshot(res, hydrateMessages: hydrateNow)
                }
                if actionStr != "clear", let output = res["output"] as? String, !output.isEmpty {
                    appendEntry(ChatEntry(id: UUID().uuidString, kind: .notice(level: "info"), text: output, timestamp: Date()))
                }
                if let rawModels = res["models"],
                   let decoded = WireDecoder.decode([DiscoveredModelDTO].self, from: rawModels) {
                    discoveredModels = decoded.map { $0.toDomain() }
                    // If this is a fresh empty session whose active model is not in any connected provider's live catalog,
                    // automatically pick the first live model so the user can chat immediately after signing in.
                    if entries.isEmpty,
                       !isBusy,
                       !discoveredModels.isEmpty,
                       !discoveredModels.contains(where: { $0.id == activeModel }) {
                        let activeProv = String(activeModel.split(separator: "/").first ?? "")
                        let activeProvConnected = providers.first(where: { $0.providerId == activeProv })?.connected ?? false
                        if !activeProvConnected, let firstLive = discoveredModels.first {
                            selectModel(firstLive.id)
                        } else {
                            checkModelHealth(warmUp: false)
                        }
                    } else if modelHealthStatus == "unknown" {
                        checkModelHealth(warmUp: false)
                    }
                }
            }
            callback?(obj)
            return
        }

        guard packetType == "event", let event = obj["event"] as? String else { return }
        let data = obj["data"] as? [String: Any] ?? [:]

        switch event {
        case "ready":
            statusActivity = nil
            applySnapshot(data, hydrateMessages: true)
            if let pv = data["protocolVersion"] as? Int, pv != Self.supportedProtocolVersion {
                appendEntry(ChatEntry(
                    id: UUID().uuidString,
                    kind: .notice(level: "warn"),
                    text: "Anvil CLI RPC protocol v\(pv) differs from Anvil.app (expected v\(Self.supportedProtocolVersion)). Re-run ./setup.sh to keep CLI and app in sync.",
                    timestamp: Date()
                ))
            }
            refreshModels()

        case "turn_start":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            if !evSid.isEmpty {
                runningSessionIds.insert(evSid)
            }
            if evSid == sessionId {
                isBusy = true
                streamState.beginTurn()
            }

        case "text_delta":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            guard evSid == sessionId else { return }
            if let chunk = data["text"] as? String {
                streamState.text.append(chunk)
            }

        case "thinking_delta":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            guard evSid == sessionId else { return }
            if let chunk = data["thinking"] as? String {
                streamState.thinking.append(chunk)
            }

        case "stream_metrics":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            guard evSid == sessionId else { return }
            if let tps = data["tokensPerSec"] as? Int {
                streamState.tokensPerSec = tps
            }
            if let pre = data["preflightMs"] as? Int {
                streamState.preflightMs = pre
            }
            if let http = data["httpHeadersMs"] as? Int {
                streamState.httpHeadersMs = http
            }
            if let ttft = data["ttftMs"] as? Int {
                streamState.ttftMs = ttft
            }
            if let firstText = data["firstTextMs"] as? Int {
                streamState.firstTextMs = firstText
            }
            if let elapsed = data["elapsedMs"] as? Int {
                streamState.elapsedMs = elapsed
            }

        case "tool_start":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            guard evSid == sessionId else { return }
            let tool = ToolExecution(
                id: (data["id"] as? String) ?? UUID().uuidString,
                name: (data["name"] as? String) ?? "tool",
                target: (data["target"] as? String) ?? "",
                status: "running",
                output: "",
                diff: nil,
                durationMs: nil
            )
            streamState.runningTools.append(tool)

        case "tool_progress":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            guard evSid == sessionId else { return }
            if let id = data["id"] as? String, let chunk = data["chunk"] as? String,
               let idx = streamState.runningTools.firstIndex(where: { $0.id == id }) {
                streamState.runningTools[idx].output = String((streamState.runningTools[idx].output + chunk).suffix(4000))
            }

        case "tool_end":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            guard evSid == sessionId else { return }
            let id = (data["id"] as? String) ?? UUID().uuidString
            streamState.runningTools.removeAll(where: { $0.id == id })
            let resObj = data["result"] as? [String: Any] ?? [:]
            let isError = (resObj["isError"] as? Bool) ?? false
            let denied = (data["denied"] as? Bool) ?? false
            let tool = ToolExecution(
                id: id,
                name: (data["name"] as? String) ?? "tool",
                target: (data["target"] as? String) ?? "",
                status: denied ? "denied" : (isError ? "error" : "done"),
                output: String(((resObj["output"] as? String) ?? "").prefix(16_000)),
                diff: (resObj["diff"] as? String).map { String($0.prefix(16_000)) },
                durationMs: data["durationMs"] as? Int
            )
            appendEntry(ChatEntry(id: UUID().uuidString, kind: .tool(tool), text: "", timestamp: Date()))

        case "message_complete":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            guard evSid == sessionId else { return }
            if let msg = data["message"] as? [String: Any],
               let role = msg["role"] as? String {
                if role == "user",
                   let serverId = msg["id"] as? String,
                   !serverId.isEmpty,
                   let idx = entries.lastIndex(where: {
                       if case .user = $0.kind { return true }
                       return false
                   }) {
                    let old = entries[idx]
                    if old.id != serverId {
                        entries[idx] = ChatEntry(
                            id: serverId,
                            kind: old.kind,
                            text: old.text,
                            timestamp: old.timestamp
                        )
                    }
                } else if role == "assistant",
                          let parts = msg["content"] as? [[String: Any]] {
                    let text = parts
                        .filter { ($0["type"] as? String) == "text" }
                        .compactMap { $0["text"] as? String }
                        .joined()
                    let thinking = parts
                        .filter { ($0["type"] as? String) == "thinking" }
                        .compactMap { $0["thinking"] as? String }
                        .joined()
                    streamState.text = ""
                    streamState.thinking = ""
                    if !text.isEmpty || !thinking.isEmpty {
                        appendEntry(ChatEntry(
                            id: (msg["id"] as? String) ?? UUID().uuidString,
                            kind: .assistant(model: msg["model"] as? String, thinking: thinking.isEmpty ? nil : thinking),
                            text: text,
                            timestamp: Date()
                        ))
                    }
                }
            }

        case "permission_request":
            let reqSid = (data["sessionId"] as? String) ?? sessionId
            let prompt = Self.parsePermissionPrompt(data, fallbackSessionId: reqSid)
            pendingPermissionsBySession[reqSid] = prompt
            if !reqSid.isEmpty {
                permissionWaitingSessionIds.insert(reqSid)
            }

        case "turn_end":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            let wasAborted = (data["aborted"] as? Bool) ?? false
            runningSessionIds.remove(evSid)
            pendingPermissionsBySession.removeValue(forKey: evSid)
            permissionWaitingSessionIds.remove(evSid)
            guard evSid == sessionId else { return }
            isBusy = false
            if let rawLat = data["latency"],
               let decodedLat = WireDecoder.decode(TurnLatencyDTO.self, from: rawLat) {
                var updated = latencySummary
                updated.last = decodedLat.toDomain()
                latencySummary = updated
            }
            streamState.text = ""
            streamState.thinking = ""
            streamState.runningTools = []
            streamState.turnStartedAt = nil
            workspaceFilesVersion += 1
            sendRpc(method: "snapshot")

            if let immediate = pendingImmediateMessage {
                pendingImmediateMessage = nil
                statusActivity = nil
                dispatchQueuedItem(immediate)
            } else if !wasAborted && !queuedMessages.isEmpty {
                let nextItem = queuedMessages.removeFirst()
                dispatchQueuedItem(nextItem)
            }

        case "browser_command":
            guard let requestId = data["requestId"] as? String else { return }
            let action = (data["action"] as? String) ?? ""
            if action != "get_url" {
                openRightPanel(.browser)
            }
            Task { @MainActor [weak self] in
                guard let self else { return }
                var result = await self.browserController.executeRpcCommand(data)
                result["requestId"] = requestId
                self.sendRpc(method: "browser_result", params: result)
            }

        case "provider_auth_updated":
            if let raw = data["providers"] as? [[String: Any]] {
                parseProviders(raw)
            }
            let pid = (data["providerId"] as? String) ?? "provider"
            if let err = data["error"] as? String, !err.isEmpty {
                providerAuthNotice = "Authorization failed for \(pid): \(err)"
            } else if (data["loggedOut"] as? Bool) == true {
                providerAuthNotice = "Logged out of \(pid)."
            } else if (data["ok"] as? Bool) == true {
                let acct = (data["accountLabel"] as? String)
                providerAuthNotice = acct != nil ? "Connected \(pid) (\(acct!))." : "Connected \(pid)."
                refreshModels()
            }

        case "state_changed":
            if let mode = data["mode"] as? String { activeMode = mode }
            if let m = data["model"] as? String { activeModel = m }
            if let eff = data["effort"] as? String, let parsed = EffortLevel(rawValue: eff) {
                effortLevel = parsed
            }
            if let ag = data["agent"] as? [String: Any], let name = ag["name"] as? String {
                activeAgent = name
            }
            if let y = data["yolo"] as? Bool { yolo = y }
            if let v = data["verifyToolResponses"] as? Bool { verifyToolResponses = v }

        case "mcp_updated":
            if let srvs = data["servers"] as? [[String: Any]] {
                parseMcpServers(srvs)
            }

        case "todos_updated":
            let evSid = (data["sessionId"] as? String) ?? sessionId
            guard evSid == sessionId else { return }
            if let rawTodos = data["todos"],
               let decoded = WireDecoder.decode([TodoItemDTO].self, from: rawTodos) {
                taskSteps = decoded.map { $0.toDomain() }
            }

        case "sessions_updated":
            if let rawRunning = data["runningSessionIds"] as? [String] {
                runningSessionIds = Set(rawRunning)
                isBusy = runningSessionIds.contains(sessionId)
            }
            if let rawWaiting = data["permissionWaitingSessionIds"] as? [String] {
                permissionWaitingSessionIds = Set(rawWaiting)
            }
            if let rawSessions = data["sessions"],
               let decoded = WireDecoder.decode([SessionDTO].self, from: rawSessions) {
                sessions = decoded.map { $0.toDomain() }
            }

        case "log":
            let msg = (data["message"] as? String) ?? ""
            let lvl = (data["level"] as? String) ?? "info"
            if !msg.isEmpty {
                appendEntry(ChatEntry(id: UUID().uuidString, kind: .notice(level: lvl), text: msg, timestamp: Date()))
            }

        case "error":
            let msg = (data["message"] as? String) ?? "Unknown error"
            isBusy = false
            appendEntry(ChatEntry(id: UUID().uuidString, kind: .notice(level: "error"), text: msg, timestamp: Date()))
            if msg.localizedCaseInsensitiveContains("Paid Tier")
                || msg.localizedCaseInsensitiveContains("Free Tier")
                || msg.localizedCaseInsensitiveContains("limit: 0")
                || msg.localizedCaseInsensitiveContains("upgraded billing") {
                refreshModels()
            }

        default:
            break
        }
    }

    private func applySnapshot(_ snap: [String: Any], hydrateMessages: Bool = false) {
        if let pv = snap["protocolVersion"] as? Int {
            rpcProtocolVersion = pv
        }
        if let caps = snap["capabilities"] as? [String] {
            rpcCapabilities = Set(caps)
        }
        if let cwd = snap["cwd"] as? String {
            let normalized = Self.normalizePath(cwd)
            if normalized != workspacePath {
                workspaceFilesVersion += 1
            }
            workspacePath = normalized
            ensureProjectTracked(normalized)
        }
        if let trusted = snap["workspaceTrusted"] as? Bool, workspaceTrusted != trusted {
            workspaceTrusted = trusted
        }
        if snap.keys.contains("gitBranch") {
            let nextBranch = snap["gitBranch"] as? String
            if gitBranch != nextBranch { gitBranch = nextBranch }
        }
        if let sid = snap["sessionId"] as? String, sessionId != sid { sessionId = sid }
        if let mode = snap["mode"] as? String, activeMode != mode { activeMode = mode }
        if let rawModes = snap["modes"],
           let decoded = WireDecoder.decode([ModeDTO].self, from: rawModes),
           !decoded.isEmpty {
            let nextModes = decoded.map { $0.toDomain() }
            if modes != nextModes { modes = nextModes }
        }
        if let model = snap["model"] as? String, activeModel != model { activeModel = model }
        if let defModel = snap["defaultModel"] as? String, defaultModel != defModel { defaultModel = defModel }
        if let rolesObj = snap["roles"] as? [String: String], modelRoles != rolesObj { modelRoles = rolesObj }
        if let fb = snap["fallbacks"] as? [String], fallbackModels != fb { fallbackModels = fb }
        if let eff = snap["effort"] as? String, let parsed = EffortLevel(rawValue: eff), effortLevel != parsed {
            effortLevel = parsed
        }
        if let ag = snap["agent"] as? [String: Any], let name = ag["name"] as? String, activeAgent != name {
            activeAgent = name
        }
        if let y = snap["yolo"] as? Bool, yolo != y { yolo = y }
        if let v = snap["verifyToolResponses"] as? Bool, verifyToolResponses != v {
            verifyToolResponses = v
        }

        if let toolsList = snap["builtinTools"] as? [String], !toolsList.isEmpty {
            builtinTools = toolsList
        }

        if let rawAgents = snap["agents"],
           let decoded = WireDecoder.decode([AgentSummaryDTO].self, from: rawAgents) {
            agents = decoded.map { $0.toDomain() }
        }

        if let detailedList = snap["agentsDetailed"] as? [[String: Any]] {
            agentsDetailed = detailedList.compactMap { a in
                guard let name = a["name"] as? String else { return nil }
                let rawPerms = (a["permissions"] as? [[String: Any]]) ?? []
                let perms: [AgentPermissionRule] = rawPerms.compactMap { r in
                    guard let tool = r["tool"] as? String,
                          let actStr = r["action"] as? String,
                          let act = ToolPermissionAction(rawValue: actStr) else { return nil }
                    return AgentPermissionRule(
                        tool: tool,
                        pattern: (r["pattern"] as? String) ?? "",
                        action: act
                    )
                }
                let effVal = (a["effort"] as? String).flatMap { EffortLevel(rawValue: $0) }
                return AgentDetail(
                    name: name,
                    badge: (a["badge"] as? String) ?? name.uppercased(),
                    color: (a["color"] as? String) ?? "cyan",
                    description: (a["description"] as? String) ?? "",
                    systemPrompt: (a["systemPrompt"] as? String) ?? "",
                    model: a["model"] as? String,
                    effort: effVal,
                    readOnly: (a["readOnly"] as? Bool) ?? false,
                    enabled: (a["enabled"] as? Bool) ?? true,
                    source: (a["source"] as? String) ?? "builtin",
                    allowedTools: (a["allowedTools"] as? [String]) ?? [],
                    deniedTools: (a["deniedTools"] as? [String]) ?? [],
                    allowedMcpServers: a["allowedMcpServers"] as? [String],
                    permissions: perms
                )
            }
        }

        if let nativeObj = snap["native"] as? [String: Any] {
            nativeRustActive = (nativeObj["available"] as? Bool) ?? false
            nativeFeatures = (nativeObj["features"] as? [String]) ?? []
        }

        if let srvs = snap["mcpServers"] as? [[String: Any]] {
            parseMcpServers(srvs)
        }
        if let rawProviders = snap["providers"] as? [[String: Any]] {
            parseProviders(rawProviders)
        }
        if let storage = snap["authStorage"] as? [String: Any] {
            parseAuthStorage(storage)
        }
        if let rawPlugins = snap["plugins"] as? [[String: Any]] {
            parsePlugins(rawPlugins)
        }
        if let rawSkills = snap["skills"] as? [[String: Any]] {
            parseSkills(rawSkills)
        }
        if let rawCommands = snap["commands"] as? [[String: Any]] {
            parseSlashCommands(rawCommands)
        }

        if let rawCtx = snap["context"],
           let decoded = WireDecoder.decode(ContextStatsDTO.self, from: rawCtx) {
            contextStats = decoded.toDomain()
        }

        if let rawUsage = snap["usage"],
           let decoded = WireDecoder.decode(UsageStatsDTO.self, from: rawUsage) {
            usageStats = decoded.toDomain()
        }

        if let rawLatency = snap["latency"],
           let decoded = WireDecoder.decode(LatencySummaryDTO.self, from: rawLatency) {
            latencySummary = decoded.toDomain()
        }

        if let rawTodos = snap["todos"],
           let decoded = WireDecoder.decode([TodoItemDTO].self, from: rawTodos) {
            taskSteps = decoded.map { $0.toDomain() }
        }

        if let rawRunning = snap["runningSessionIds"] as? [String] {
            runningSessionIds = Set(rawRunning)
            isBusy = runningSessionIds.contains(sessionId)
        }

        if let rawWaiting = snap["permissionWaitingSessionIds"] as? [String] {
            permissionWaitingSessionIds = Set(rawWaiting)
        }

        if let rawPerms = snap["pendingPermissions"] as? [[String: Any]] {
            var nextMap: [String: PermissionPrompt] = [:]
            for item in rawPerms {
                let sid = (item["sessionId"] as? String) ?? sessionId
                nextMap[sid] = Self.parsePermissionPrompt(item, fallbackSessionId: sid)
            }
            pendingPermissionsBySession = nextMap
        }

        if let rawSessions = snap["sessions"],
           let decoded = WireDecoder.decode([SessionDTO].self, from: rawSessions) {
            sessions = decoded.map { $0.toDomain() }
        }

        if hydrateMessages, let msgs = snap["messages"] as? [[String: Any]] {
            hydrateEntries(from: msgs)
        }
    }

    private static func parsePermissionPrompt(_ data: [String: Any], fallbackSessionId: String) -> PermissionPrompt {
        let inputObj = data["input"] ?? [:]
        let prettyData = try? JSONSerialization.data(withJSONObject: inputObj, options: [.prettyPrinted])
        let prettyStr = prettyData.flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        return PermissionPrompt(
            requestId: (data["requestId"] as? String) ?? "",
            sessionId: (data["sessionId"] as? String) ?? fallbackSessionId,
            agentName: data["agentName"] as? String,
            tool: (data["tool"] as? String) ?? "tool",
            target: (data["target"] as? String) ?? "",
            description: (data["description"] as? String) ?? "",
            argsPretty: prettyStr
        )
    }

    private func hydrateEntries(from messages: [[String: Any]]) {
        let nextEntries = buildEntries(from: messages, defaultAgent: activeAgent)
        if entries != nextEntries {
            entries = nextEntries
        }
        if !sessionId.isEmpty {
            cacheEntries(nextEntries, for: sessionId)
        }
    }

    private func buildEntries(from messages: [[String: Any]], defaultAgent: String) -> [ChatEntry] {
        var rebuilt: [ChatEntry] = []
        var toolTargets: [String: String] = [:]

        for msg in messages {
            let role = (msg["role"] as? String) ?? ""
            let msgId = (msg["id"] as? String) ?? UUID().uuidString
            let tsMs = (msg["timestamp"] as? Double) ?? (Date().timeIntervalSince1970 * 1000.0)
            let date = Date(timeIntervalSince1970: tsMs / 1000.0)
            let parts = (msg["content"] as? [[String: Any]]) ?? []

            switch role {
            case "user":
                var mainTexts: [String] = []
                var attachLabels: [String] = []
                var imageCount = 0
                for p in parts {
                    let kind = (p["type"] as? String) ?? ""
                    if kind == "text", let t = p["text"] as? String {
                        if t.hasPrefix("<attached_file name=\"") {
                            let afterPrefix = t.dropFirst("<attached_file name=\"".count)
                            if let quoteIdx = afterPrefix.firstIndex(of: "\"") {
                                attachLabels.append(String(afterPrefix[..<quoteIdx]))
                            } else {
                                attachLabels.append("attached file")
                            }
                        } else {
                            mainTexts.append(t)
                        }
                    } else if kind == "image" {
                        imageCount += 1
                    }
                }
                if imageCount > 0 {
                    attachLabels.append(imageCount == 1 ? "image" : "\(imageCount) images")
                }
                let combined = mainTexts.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                if !combined.isEmpty || !attachLabels.isEmpty {
                    rebuilt.append(ChatEntry(
                        id: msgId,
                        kind: .user(agent: defaultAgent, attachments: attachLabels),
                        text: combined,
                        timestamp: date
                    ))
                }

            case "assistant":
                let text = parts
                    .filter { ($0["type"] as? String) == "text" }
                    .compactMap { $0["text"] as? String }
                    .joined()
                let thinking = parts
                    .filter { ($0["type"] as? String) == "thinking" }
                    .compactMap { $0["thinking"] as? String }
                    .joined()
                for p in parts where (p["type"] as? String) == "tool_use" {
                    if let tid = p["id"] as? String {
                        let input = p["input"] as? [String: Any] ?? [:]
                        let target = (input["path"] as? String)
                            ?? (input["command"] as? String)
                            ?? (input["pattern"] as? String)
                            ?? (input["url"] as? String)
                            ?? ""
                        toolTargets[tid] = target
                    }
                }
                if !text.isEmpty || !thinking.isEmpty {
                    rebuilt.append(ChatEntry(
                        id: msgId,
                        kind: .assistant(model: msg["model"] as? String, thinking: thinking.isEmpty ? nil : thinking),
                        text: text,
                        timestamp: date
                    ))
                }

            case "tool":
                for p in parts where (p["type"] as? String) == "tool_result" {
                    let tid = (p["toolUseId"] as? String) ?? UUID().uuidString
                    let name = (p["toolName"] as? String) ?? "tool"
                    let isError = (p["isError"] as? Bool) ?? false
                    let output = String(((p["content"] as? String) ?? "").prefix(16_000))
                    let diff = (p["diff"] as? String).map { String($0.prefix(16_000)) }
                    let tool = ToolExecution(
                        id: tid,
                        name: name,
                        target: toolTargets[tid] ?? "",
                        status: isError ? "error" : "done",
                        output: output,
                        diff: diff,
                        durationMs: nil
                    )
                    rebuilt.append(ChatEntry(
                        id: "\(msgId)_\(tid)",
                        kind: .tool(tool),
                        text: "",
                        timestamp: date
                    ))
                }

            default:
                break
            }
        }

        if rebuilt.count > Self.maxFeedItems {
            return Array(rebuilt.suffix(Self.maxFeedItems))
        }
        return rebuilt
    }

    private func parseMcpServers(_ srvs: [[String: Any]]) {
        mcpServers = srvs.compactMap { s in
            guard let name = s["name"] as? String else { return nil }
            let rawTools = (s["tools"] as? [[String: Any]]) ?? []
            let toolDetails: [McpToolDetail] = rawTools.compactMap { t in
                guard let tName = t["name"] as? String else { return nil }
                return McpToolDetail(
                    name: tName,
                    qualifiedName: (t["qualifiedName"] as? String) ?? "mcp__\(name)__\(tName)",
                    description: (t["description"] as? String) ?? "",
                    parametersSummary: (t["parametersSummary"] as? String) ?? "",
                    enabled: (t["enabled"] as? Bool) ?? true
                )
            }
            let resources = (s["resources"] as? [[String: Any]])?.count ?? 0
            return McpServerSummary(
                name: name,
                status: (s["status"] as? String) ?? "disconnected",
                enabled: (s["enabled"] as? Bool) ?? true,
                source: (s["source"] as? String) ?? "global",
                toolCount: toolDetails.count,
                resourceCount: resources,
                error: s["error"] as? String,
                disabledTools: (s["disabledTools"] as? [String]) ?? [],
                tools: toolDetails,
                configJson: (s["configJson"] as? String) ?? ""
            )
        }
    }

    private func parseAuthStorage(_ obj: [String: Any]) {
        if let label = obj["label"] as? String {
            authStorageLabel = label
        }
        if let enc = obj["encrypted"] as? Bool {
            authStorageEncrypted = enc
        }
    }

    private func parseProviders(_ raw: [[String: Any]]) {
        if let decoded = WireDecoder.decode([ProviderAuthDTO].self, from: raw) {
            providers = decoded.map { $0.toDomain() }
        }
    }

    private func parsePlugins(_ raw: [[String: Any]]) {
        if let decoded = WireDecoder.decode([PluginDTO].self, from: raw) {
            plugins = decoded.map { $0.toDomain() }
        }
    }

    private func parseSkills(_ raw: [[String: Any]]) {
        if let decoded = WireDecoder.decode([SkillDTO].self, from: raw) {
            skills = decoded.map { $0.toDomain() }
        }
    }

    private func parseSlashCommands(_ raw: [[String: Any]]) {
        if let decoded = WireDecoder.decode([SlashCommandDTO].self, from: raw), !decoded.isEmpty {
            slashCommands = decoded.map { $0.toDomain() }
        }
    }

    private func appendEntry(_ entry: ChatEntry) {
        entries.append(entry)
        if entries.count > Self.maxFeedItems {
            entries.removeFirst(entries.count - Self.maxFeedItems)
        }
    }
}
