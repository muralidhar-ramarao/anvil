import Foundation
import AppKit

@MainActor
final class AnvilClient: ObservableObject {
    private static let maxFeedItems = 250

    @Published var workspacePath: String
    @Published var gitBranch: String? = nil
    @Published var sessionId: String = ""
    @Published var activeModel: String = "anthropic/claude-sonnet-4-5"
    @Published var activeAgent: String = "build"
    @Published var agents: [AgentSummary] = [
        AgentSummary(name: "build", badge: "BUILD", description: "Full coding agent", readOnly: false),
        AgentSummary(name: "plan", badge: "PLAN", description: "Read-only architect", readOnly: true),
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

    init(workspacePath: String = FileManager.default.homeDirectoryForCurrentUser.path) {
        self.workspacePath = workspacePath
    }

    func connect(to directory: String? = nil) {
        if let dir = directory {
            self.workspacePath = dir
        }
        disconnect()
        connectionError = nil
        stderrBuffer = ""
        statusActivity = "Starting Anvil engine..."

        guard let launch = resolveAnvilExecutable() else {
            connectionError = "Could not locate `anvil` or `node dist/cli.js`. Run `./setup.sh` and `npm link` in your anvil folder first."
            statusActivity = nil
            return
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: launch.executable)
        proc.arguments = launch.arguments + ["rpc", "--cwd", workspacePath]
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
                self?.consumeStdout(data)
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
                guard let self else { return }
                self.stderrBuffer = String((self.stderrBuffer + text).suffix(8192))
            }
        }

        proc.terminationHandler = { [weak self] p in
            Task { @MainActor [weak self] in
                guard let self else { return }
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
            self.connectionError = "Failed to launch Anvil RPC: \(error.localizedDescription)"
            self.statusActivity = nil
        }
    }

    func disconnect() {
        stdoutPipe?.fileHandleForReading.readabilityHandler = nil
        stderrPipe?.fileHandleForReading.readabilityHandler = nil
        if let proc = process, proc.isRunning {
            sendRpc(method: "shutdown")
            proc.terminate()
        }
        process = nil
        stdinPipe = nil
        stdoutPipe = nil
        stderrPipe = nil
        lineBuffer.removeAll()
        stderrBuffer = ""
        isConnected = false
        isBusy = false
    }

    func sendUserInput(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, isConnected else { return }

        if trimmed.hasPrefix("/") {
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

        appendEntry(ChatEntry(
            id: UUID().uuidString,
            kind: .user(agent: activeAgent),
            text: trimmed,
            timestamp: Date()
        ))
        isBusy = true
        streamingText = ""
        streamingThinking = ""
        runningTools = []
        sendRpc(method: "prompt", params: ["text": trimmed])
    }

    func abort() {
        sendRpc(method: "abort")
    }

    func selectModel(_ spec: String) {
        guard isConnected else { return }
        statusActivity = "Switching model..."
        sendRpc(method: "set_model", params: ["model": spec])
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
        if let sid = sessionId {
            sendRpc(method: "switch_session", params: ["sessionId": sid])
        } else {
            sendRpc(method: "switch_session")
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

    func chooseWorkspaceFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = "Open Workspace"
        if panel.runModal() == .OK, let url = panel.url {
            entries.removeAll()
            connect(to: url.path)
        }
    }

    private func sendRpc(method: String, params: [String: Any] = [:]) {
        guard isConnected,
              let proc = process,
              proc.isRunning,
              let stdin = stdinPipe?.fileHandleForWriting else {
            return
        }
        reqCounter += 1
        let payload: [String: Any] = [
            "id": "mac_\(reqCounter)",
            "method": method,
            "params": params,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              var line = String(data: data, encoding: .utf8) else { return }
        line.append("\n")
        if let bytes = line.data(using: .utf8) {
            do {
                try stdin.write(contentsOf: bytes)
            } catch {
                self.isConnected = false
                self.connectionError = "Lost connection to Anvil RPC (\(error.localizedDescription)). Click Reconnect."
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
            if let ok = obj["ok"] as? Bool, !ok {
                let err = obj["error"] as? String ?? "RPC error"
                appendEntry(ChatEntry(id: UUID().uuidString, kind: .notice(level: "error"), text: err, timestamp: Date()))
                return
            }
            if let res = obj["result"] as? [String: Any] {
                if let output = res["output"] as? String, !output.isEmpty {
                    appendEntry(ChatEntry(id: UUID().uuidString, kind: .notice(level: "info"), text: output, timestamp: Date()))
                }
                if let action = res["action"] as? String, action == "clear" {
                    entries.removeAll()
                }
                if let snap = res["snapshot"] as? [String: Any] {
                    applySnapshot(snap)
                } else if res["sessionId"] != nil {
                    applySnapshot(res)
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
            return
        }

        guard packetType == "event", let event = obj["event"] as? String else { return }
        let data = obj["data"] as? [String: Any] ?? [:]

        switch event {
        case "ready":
            statusActivity = nil
            applySnapshot(data)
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
            if let m = data["model"] as? String { activeModel = m }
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

    private func applySnapshot(_ snap: [String: Any]) {
        if let cwd = snap["cwd"] as? String { workspacePath = cwd }
        gitBranch = snap["gitBranch"] as? String
        if let sid = snap["sessionId"] as? String { sessionId = sid }
        if let model = snap["model"] as? String { activeModel = model }
        if let ag = snap["agent"] as? [String: Any], let name = ag["name"] as? String {
            activeAgent = name
        }
        if let y = snap["yolo"] as? Bool { yolo = y }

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
    }

    private func parseMcpServers(_ srvs: [[String: Any]]) {
        mcpServers = srvs.compactMap { s in
            guard let name = s["name"] as? String else { return nil }
            let tools = (s["tools"] as? [[String: Any]])?.count ?? 0
            let resources = (s["resources"] as? [[String: Any]])?.count ?? 0
            return McpServerSummary(
                name: name,
                status: (s["status"] as? String) ?? "disconnected",
                toolCount: tools,
                resourceCount: resources,
                error: s["error"] as? String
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

        // 3. Check sibling dist/cli.js or common unzip locations with any discovered node binary
        let nodePath = searchBins.map({ "\($0)/node" }).first(where: { fm.isExecutableFile(atPath: $0) })
        let cliCandidates = [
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
