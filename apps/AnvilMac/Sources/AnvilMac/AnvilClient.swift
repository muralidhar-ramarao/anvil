import Foundation
import AppKit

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
        "read", "hash_edit", "edit", "write", "bash", "glob", "grep", "ls", "webfetch", "subagent", "todo_read", "todo_write",
    ]
    @Published var yolo: Bool = false
    @Published var nativeRustActive: Bool = false
    @Published var nativeFeatures: [String] = []
    @Published var mcpServers: [McpServerSummary] = []
    @Published var sessions: [SessionItem] = []
    @Published var discoveredModels: [DiscoveredModel] = []
    @Published var contextStats: ContextStats = ContextStats()
    @Published var usageStats: UsageStats = UsageStats()
    @Published var tokensPerSec: Int = 0

    @Published var entries: [ChatEntry] = []
    @Published var pendingAttachments: [ComposerAttachment] = []
    @Published var streamingText: String = ""
    @Published var streamingThinking: String = ""
    @Published var runningTools: [ToolExecution] = []
    @Published var isConnected: Bool = false
    @Published var isBusy: Bool = false
    @Published var statusActivity: String? = nil
    @Published var connectionError: String? = nil
    @Published var pendingPermission: PermissionPrompt? = nil

    private var process: Process?
    private var stdinPipe: Pipe?
    private var stdoutPipe: Pipe?
    private var stderrPipe: Pipe?
    private var stderrBuffer: String = ""
    private var lineBuffer = Data()
    private var reqCounter = 0
    private var connectionGeneration = 0
    private var pendingMethods: [String: String] = [:]
    private var responseCallbacks: [String: ([String: Any]) -> Void] = [:]

    init(workspacePath: String = FileManager.default.homeDirectoryForCurrentUser.path) {
        let normalized = Self.normalizePath(workspacePath)
        self.workspacePath = normalized
        self.projects = Self.loadSavedProjects()
        if let first = self.projects.first, FileManager.default.fileExists(atPath: first.path) {
            self.workspacePath = first.path
        } else {
            ensureProjectTracked(normalized)
        }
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

        guard let launch = resolveAnvilExecutable() else {
            connectionError = "Could not locate `anvil` or `node dist/cli.js`. Run `./setup.sh` in your anvil folder first."
            statusActivity = nil
            return
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: launch.executable)
        proc.arguments = launch.arguments + ["rpc", "--cwd", workspacePath, "--continue"]
        proc.currentDirectoryURL = URL(fileURLWithPath: workspacePath)

        // Enrich PATH for macOS .app bundles (embedded node dir, Homebrew, nvm, volta, mise, asdf, cargo)
        var env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var extraDirs: [String] = []
        let execDir = URL(fileURLWithPath: launch.executable).deletingLastPathComponent().path
        if !execDir.isEmpty && execDir != "/usr/bin" {
            extraDirs.append(execDir)
        }
        extraDirs.append(contentsOf: [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.cargo/bin",
            "\(home)/.volta/bin",
            "\(home)/.fnm/current/bin",
            "\(home)/.local/share/mise/shims",
            "\(home)/.asdf/shims",
            "\(home)/.npm-global/bin",
            "\(home)/.local/bin",
        ])
        env["PATH"] = "\(extraDirs.joined(separator: ":")):\(env["PATH"] ?? "/usr/bin:/bin")"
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

        outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            Task { @MainActor [weak self] in
                guard let self, self.connectionGeneration == generation, self.process === proc else { return }
                self.consumeStdout(data)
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
        lineBuffer.removeAll()
        pendingMethods.removeAll()
        responseCallbacks.removeAll()
        stderrBuffer = ""
        isConnected = false
        isBusy = false
        statusActivity = nil
        pendingPermission = nil
        streamingText = ""
        streamingThinking = ""
        runningTools = []
        tokensPerSec = 0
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

        if trimmed.hasPrefix("/") && pendingAttachments.isEmpty {
            if trimmed.lowercased().hasPrefix("/compact") {
                statusActivity = "Compacting conversation..."
            } else if trimmed.lowercased().hasPrefix("/reload") {
                statusActivity = "Reloading extensions..."
            } else if trimmed.lowercased().hasPrefix("/mcp reload") {
                statusActivity = "Reloading MCP servers..."
            }
            sendRpc(method: "command", params: ["input": trimmed])
            return
        }

        let attached = pendingAttachments
        pendingAttachments.removeAll()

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
        streamingText = ""
        streamingThinking = ""
        runningTools = []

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
        pendingPermission = nil
        sendRpc(method: "abort")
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
        sendRpc(method: "set_model", params: ["model": spec])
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

    func switchSession(_ sessionId: String?) {
        guard isConnected else { return }
        entries.removeAll()
        pendingAttachments.removeAll()
        streamingText = ""
        streamingThinking = ""
        runningTools = []
        if let sid = sessionId {
            sendRpc(method: "switch_session", params: ["sessionId": sid])
        } else {
            sendRpc(method: "switch_session")
        }
    }

    func deleteSession(_ sessionId: String) {
        guard isConnected else { return }
        sendRpc(method: "delete_session", params: ["sessionId": sessionId])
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
        pendingPermission = nil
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

    private func consumeStdout(_ data: Data) {
        lineBuffer.append(data)
        while let newlineRange = lineBuffer.firstRange(of: Data([0x0A])) {
            let lineData = lineBuffer.subdata(in: 0..<newlineRange.lowerBound)
            lineBuffer.removeSubrange(0..<newlineRange.upperBound)
            guard !lineData.isEmpty,
                  let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any] else {
                continue
            }
            handlePacket(obj)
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
                if let output = res["output"] as? String, !output.isEmpty {
                    appendEntry(ChatEntry(id: UUID().uuidString, kind: .notice(level: "info"), text: output, timestamp: Date()))
                }
                if actionStr == "clear" {
                    entries.removeAll()
                }
                if let snap = res["snapshot"] as? [String: Any] {
                    applySnapshot(snap, hydrateMessages: hydrateNow)
                } else if res["sessionId"] != nil {
                    applySnapshot(res, hydrateMessages: hydrateNow)
                }
                if let models = res["models"] as? [[String: Any]] {
                    discoveredModels = models.compactMap { m in
                        guard let provider = m["provider"] as? String,
                              let id = m["id"] as? String else { return nil }
                        return DiscoveredModel(
                            provider: provider,
                            modelId: id,
                            name: (m["name"] as? String) ?? id,
                            contextWindow: (m["contextWindow"] as? Int) ?? 128_000,
                            supportsThinking: (m["supportsThinking"] as? Bool) ?? false
                        )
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

        case "text_delta":
            if let chunk = data["text"] as? String {
                streamingText.append(chunk)
            }

        case "thinking_delta":
            if let chunk = data["thinking"] as? String {
                streamingThinking.append(chunk)
            }

        case "stream_metrics":
            if let tps = data["tokensPerSec"] as? Int {
                tokensPerSec = tps
            }

        case "tool_start":
            let tool = ToolExecution(
                id: (data["id"] as? String) ?? UUID().uuidString,
                name: (data["name"] as? String) ?? "tool",
                target: (data["target"] as? String) ?? "",
                status: "running",
                output: "",
                diff: nil,
                durationMs: nil
            )
            runningTools.append(tool)

        case "tool_progress":
            if let id = data["id"] as? String, let chunk = data["chunk"] as? String,
               let idx = runningTools.firstIndex(where: { $0.id == id }) {
                runningTools[idx].output = String((runningTools[idx].output + chunk).suffix(4000))
            }

        case "tool_end":
            let id = (data["id"] as? String) ?? UUID().uuidString
            runningTools.removeAll(where: { $0.id == id })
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
            if let msg = data["message"] as? [String: Any],
               (msg["role"] as? String) == "assistant",
               let parts = msg["content"] as? [[String: Any]] {
                let text = parts
                    .filter { ($0["type"] as? String) == "text" }
                    .compactMap { $0["text"] as? String }
                    .joined()
                let thinking = parts
                    .filter { ($0["type"] as? String) == "thinking" }
                    .compactMap { $0["thinking"] as? String }
                    .joined()
                streamingText = ""
                streamingThinking = ""
                if !text.isEmpty || !thinking.isEmpty {
                    appendEntry(ChatEntry(
                        id: (msg["id"] as? String) ?? UUID().uuidString,
                        kind: .assistant(model: msg["model"] as? String, thinking: thinking.isEmpty ? nil : thinking),
                        text: text,
                        timestamp: Date()
                    ))
                }
            }

        case "permission_request":
            let inputObj = data["input"] ?? [:]
            let prettyData = try? JSONSerialization.data(withJSONObject: inputObj, options: [.prettyPrinted])
            let prettyStr = prettyData.flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
            pendingPermission = PermissionPrompt(
                requestId: (data["requestId"] as? String) ?? "",
                tool: (data["tool"] as? String) ?? "tool",
                target: (data["target"] as? String) ?? "",
                description: (data["description"] as? String) ?? "",
                argsPretty: prettyStr
            )

        case "turn_end":
            isBusy = false
            streamingText = ""
            streamingThinking = ""
            runningTools = []
            sendRpc(method: "snapshot")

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

        case "mcp_updated":
            if let srvs = data["servers"] as? [[String: Any]] {
                parseMcpServers(srvs)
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
            workspacePath = normalized
            ensureProjectTracked(normalized)
        }
        if let trusted = snap["workspaceTrusted"] as? Bool { workspaceTrusted = trusted }
        gitBranch = snap["gitBranch"] as? String
        if let sid = snap["sessionId"] as? String { sessionId = sid }
        if let mode = snap["mode"] as? String { activeMode = mode }
        if let mList = snap["modes"] as? [[String: Any]] {
            let parsedModes = mList.compactMap { m -> ModeSummary? in
                guard let name = m["name"] as? String else { return nil }
                return ModeSummary(
                    name: name,
                    badge: (m["badge"] as? String) ?? name.uppercased(),
                    description: (m["description"] as? String) ?? "",
                    readOnly: (m["readOnly"] as? Bool) ?? false
                )
            }
            if !parsedModes.isEmpty { modes = parsedModes }
        }
        if let model = snap["model"] as? String { activeModel = model }
        if let eff = snap["effort"] as? String, let parsed = EffortLevel(rawValue: eff) {
            effortLevel = parsed
        }
        if let ag = snap["agent"] as? [String: Any], let name = ag["name"] as? String {
            activeAgent = name
        }
        if let y = snap["yolo"] as? Bool { yolo = y }

        if let toolsList = snap["builtinTools"] as? [String], !toolsList.isEmpty {
            builtinTools = toolsList
        }

        if let agList = snap["agents"] as? [[String: Any]] {
            agents = agList.compactMap { a in
                guard let name = a["name"] as? String else { return nil }
                return AgentSummary(
                    name: name,
                    badge: (a["badge"] as? String) ?? name.uppercased(),
                    description: (a["description"] as? String) ?? "",
                    readOnly: (a["readOnly"] as? Bool) ?? false
                )
            }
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

        if let ctx = snap["context"] as? [String: Any] {
            contextStats = ContextStats(
                contextWindow: (ctx["contextWindow"] as? Int) ?? 200_000,
                totalEstimatedTokens: (ctx["totalEstimatedTokens"] as? Int) ?? 0,
                percentUsed: (ctx["percentUsed"] as? Int) ?? 0,
                systemPromptTokens: (ctx["systemPromptTokens"] as? Int) ?? 0,
                toolSchemasTokens: (ctx["toolSchemasTokens"] as? Int) ?? 0,
                toolSchemasCount: (ctx["toolSchemasCount"] as? Int) ?? 0,
                deferredMcpCount: (ctx["deferredMcpCount"] as? Int) ?? 0,
                hasCompaction: (ctx["hasCompaction"] as? Bool) ?? false
            )
        }

        if let u = snap["usage"] as? [String: Any] {
            usageStats = UsageStats(
                inputTokens: (u["inputTokens"] as? Int) ?? 0,
                outputTokens: (u["outputTokens"] as? Int) ?? 0,
                cacheReadTokens: (u["cacheReadTokens"] as? Int) ?? 0,
                costUsd: (u["costUsd"] as? Double) ?? 0
            )
        }

        if let sess = snap["sessions"] as? [[String: Any]] {
            sessions = sess.compactMap { s in
                guard let id = s["id"] as? String else { return nil }
                let updatedMs = (s["updatedAt"] as? Double) ?? 0
                return SessionItem(
                    id: id,
                    title: (s["title"] as? String) ?? id,
                    messageCount: (s["messageCount"] as? Int) ?? 0,
                    updatedAt: Date(timeIntervalSince1970: updatedMs / 1000.0)
                )
            }
        }

        if hydrateMessages, let msgs = snap["messages"] as? [[String: Any]] {
            hydrateEntries(from: msgs)
        }
    }

    private func hydrateEntries(from messages: [[String: Any]]) {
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
                        kind: .user(agent: activeAgent, attachments: attachLabels),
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
            entries = Array(rebuilt.suffix(Self.maxFeedItems))
        } else {
            entries = rebuilt
        }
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

    private func appendEntry(_ entry: ChatEntry) {
        entries.append(entry)
        if entries.count > Self.maxFeedItems {
            entries.removeFirst(entries.count - Self.maxFeedItems)
        }
    }

    private func resolveAnvilExecutable() -> (executable: String, arguments: [String])? {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path

        // Collect all likely Node bin directories (including nvm/fnm versioned installs!)
        var searchBins: [String] = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.volta/bin",
            "\(home)/.fnm/current/bin",
            "\(home)/.local/share/mise/shims",
            "\(home)/.asdf/shims",
            "\(home)/.npm-global/bin",
            "\(home)/.local/bin",
        ]
        // Scan ~/.nvm/versions/node/*/bin (newest first)
        let nvmRoot = "\(home)/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvmRoot) {
            for ver in versions.sorted().reversed() {
                searchBins.append("\(nvmRoot)/\(ver)/bin")
            }
        }

        // 1. Embedded Info.plist paths captured by build-app.sh (most reliable for /Applications/Anvil.app!)
        let plistNode = Bundle.main.object(forInfoDictionaryKey: "AnvilNodePath") as? String
        let plistCli = Bundle.main.object(forInfoDictionaryKey: "AnvilCliScript") as? String
        if let cli = plistCli, !cli.isEmpty, fm.fileExists(atPath: cli) {
            if let node = plistNode, !node.isEmpty, fm.isExecutableFile(atPath: node) {
                return (node, [cli])
            }
            if let foundNode = searchBins.map({ "\($0)/node" }).first(where: { fm.isExecutableFile(atPath: $0) }) {
                return (foundNode, [cli])
            }
        }

        // 2. Check global `anvil` binary across Homebrew, nvm, volta, mise, asdf, npm-global
        for dir in searchBins {
            let candidate = "\(dir)/anvil"
            if fm.isExecutableFile(atPath: candidate) {
                return (candidate, [])
            }
        }

        // 3. Check installed standalone runtime, sibling dist/cli.js, or common unzip locations
        let nodePath = searchBins.map({ "\($0)/node" }).first(where: { fm.isExecutableFile(atPath: $0) })
        let cliCandidates = [
            "\(home)/.local/share/anvil/runtime/dist/cli.js",
            URL(fileURLWithPath: Bundle.main.bundlePath)
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .appendingPathComponent("dist/cli.js").path,
            "\(home)/anvil/dist/cli.js",
            "\(home)/Downloads/anvil/dist/cli.js",
            "\(home)/Desktop/anvil/dist/cli.js",
        ]
        if let nodePath {
            for cli in cliCandidates where fm.fileExists(atPath: cli) {
                return (nodePath, [cli])
            }
        }

        return nil
    }
}
