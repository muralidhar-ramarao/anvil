import SwiftUI

struct ContentView: View {
    @ObservedObject var client: AnvilClient
    @State private var draftPrompt: String = ""
    @State private var showThinking: Bool = true
    @State private var showContextPopover: Bool = false

    var body: some View {
        NavigationSplitView {
            SidebarView(client: client, showContextPopover: $showContextPopover)
                .navigationSplitViewColumnWidth(min: 230, ideal: 260, max: 320)
        } detail: {
            VStack(spacing: 0) {
                if let err = client.connectionError {
                    HStack {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                        Text(err)
                            .font(.callout)
                            .lineLimit(3)
                        Spacer()
                        Button("Reconnect") { client.connect() }
                            .buttonStyle(.borderedProminent)
                    }
                    .padding(10)
                    .background(Color.red.opacity(0.12))
                }

                // Conversation transcript
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 12) {
                            if client.entries.isEmpty && !client.isBusy {
                                EmptyStateView(client: client) { quick in
                                    client.sendUserInput(quick)
                                }
                            }

                            ForEach(client.entries) { entry in
                                EntryRowView(entry: entry, showThinking: showThinking)
                                    .id(entry.id)
                            }

                            if client.isBusy {
                                LiveStreamView(
                                    thinking: showThinking ? client.streamingThinking : "",
                                    text: client.streamingText,
                                    runningTools: client.runningTools
                                )
                                .id("live-stream")
                            }
                        }
                        .padding(16)
                    }
                    .onChange(of: client.entries.count) { _, _ in
                        if let last = client.entries.last {
                            withAnimation(.easeOut(duration: 0.15)) {
                                proxy.scrollTo(last.id, anchor: .bottom)
                            }
                        }
                    }
                    .onChange(of: client.streamingText.count) { _, _ in
                        proxy.scrollTo("live-stream", anchor: .bottom)
                    }
                }

                Divider()

                // Composer bar
                ComposerView(
                    client: client,
                    draft: $draftPrompt,
                    onSend: {
                        let text = draftPrompt
                        draftPrompt = ""
                        client.sendUserInput(text)
                    }
                )

                Divider()

                // Bottom Statusline (cwd, git branch, tokens, context %, cost, tok/s, Rust/JS)
                StatuslineBar(client: client)
            }
            .toolbar {
                ToolbarItemGroup(placement: .automatic) {
                    // Agent mode segmented picker (BUILD / PLAN)
                    Picker("Agent", selection: Binding(
                        get: { client.activeAgent },
                        set: { client.selectAgent($0) }
                    )) {
                        ForEach(client.agents.filter { $0.name != "explore" }) { ag in
                            Text(ag.badge).tag(ag.name)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 140)
                    .disabled(!client.isConnected || client.isBusy)

                    // Model picker menu
                    Menu {
                        ForEach(client.discoveredModels.prefix(25)) { m in
                            Button {
                                client.selectModel(m.id)
                            } label: {
                                HStack {
                                    Text(m.id)
                                    if m.id == client.activeModel {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                        }
                        Divider()
                        Button("Refresh Local & Cloud Models") {
                            client.refreshModels()
                        }
                    } label: {
                        Label(client.activeModel, systemImage: "cpu")
                    }
                    .disabled(!client.isConnected || client.isBusy)

                    Toggle(isOn: Binding(
                        get: { client.yolo },
                        set: { client.setYolo($0) }
                    )) {
                        Text("YOLO")
                    }
                    .toggleStyle(.switch)
                    .disabled(!client.isConnected)
                    .help("Auto-approve tool execution (still enforces explicit deny & PLAN rules)")

                    Button {
                        showThinking.toggle()
                    } label: {
                        Image(systemName: showThinking ? "brain.head.profile.fill" : "brain.head.profile")
                    }
                    .help("Toggle thinking blocks")
                }
            }
        }
        .sheet(item: $client.pendingPermission) { req in
            PermissionSheetView(request: req, client: client)
        }
        .onAppear {
            if !client.isConnected {
                client.connect()
            }
        }
    }
}

private struct SidebarView: View {
    @ObservedObject var client: AnvilClient
    @Binding var showContextPopover: Bool

    var body: some View {
        List {
            Section("Workspace") {
                VStack(alignment: .leading, spacing: 4) {
                    Text(URL(fileURLWithPath: client.workspacePath).lastPathComponent)
                        .font(.headline)
                    Text(client.workspacePath)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                    if let branch = client.gitBranch {
                        Label(branch, systemImage: "arrow.triangle.branch")
                            .font(.caption)
                            .foregroundStyle(.purple)
                    }
                }
                Button {
                    client.chooseWorkspaceFolder()
                } label: {
                    Label("Open Folder…", systemImage: "folder")
                }
            }

            Section("Context Window") {
                VStack(alignment: .leading, spacing: 6) {
                    ProgressView(value: Double(client.contextStats.percentUsed), total: 100)
                        .tint(client.contextStats.percentUsed > 80 ? .orange : .accentColor)
                    HStack {
                        Text("\(client.contextStats.percentUsed)% used")
                            .font(.caption)
                        Spacer()
                        Text("\(client.contextStats.totalEstimatedTokens / 1000)k / \(client.contextStats.contextWindow / 1000)k")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    HStack {
                        Button("Inspect") { client.sendUserInput("/context") }
                            .buttonStyle(.borderless)
                            .font(.caption)
                        Spacer()
                        Button("Compact") { client.sendUserInput("/compact") }
                            .buttonStyle(.borderless)
                            .font(.caption)
                    }
                }
            }

            Section {
                if client.mcpServers.isEmpty {
                    Text("No MCP servers configured")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(client.mcpServers) { srv in
                        HStack {
                            Circle()
                                .fill(srv.status == "connected" ? Color.green : (srv.status == "error" ? Color.red : Color.orange))
                                .frame(width: 8, height: 8)
                            VStack(alignment: .leading) {
                                Text(srv.name).font(.callout)
                                Text("\(srv.toolCount) tools • \(srv.resourceCount) res")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            } header: {
                HStack {
                    Text("MCP Servers")
                    Spacer()
                    Button {
                        client.reloadMcp()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .buttonStyle(.plain)
                    .help("Hot-reload MCP servers")
                }
            }

            Section {
                Button {
                    client.switchSession(nil)
                } label: {
                    Label("New Session", systemImage: "plus.bubble")
                }

                ForEach(client.sessions.prefix(15)) { s in
                    Button {
                        client.switchSession(s.id)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(s.title)
                                .lineLimit(1)
                                .fontWeight(s.id == client.sessionId ? .semibold : .regular)
                            Text("\(s.messageCount) msgs")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .buttonStyle(.plain)
                }
            } header: {
                Text("Sessions")
            }
        }
        .listStyle(.sidebar)
    }
}

private struct EntryRowView: View {
    let entry: ChatEntry
    let showThinking: Bool

    var body: some View {
        switch entry.kind {
        case .user(let agent):
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text("You").font(.caption).bold().foregroundStyle(.blue)
                    Text(agent.uppercased())
                        .font(.caption2)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.blue.opacity(0.15))
                        .clipShape(Capsule())
                }
                Text(entry.text)
                    .textSelection(.enabled)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.blue.opacity(0.06))
            .clipShape(RoundedRectangle(cornerRadius: 8))

        case .assistant(let model, let thinking):
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: "hammer.fill").foregroundStyle(.green)
                    Text("Anvil").font(.caption).bold().foregroundStyle(.green)
                    if let model {
                        Text(model).font(.caption2).foregroundStyle(.secondary)
                    }
                }
                if showThinking, let thinking, !thinking.isEmpty {
                    DisclosureGroup("Reasoning (\(thinking.count) chars)") {
                        Text(thinking)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 4)
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                if !entry.text.isEmpty {
                    Text(LocalizedStringKey(entry.text))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(nsColor: .controlBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 8))

        case .tool(let tool):
            ToolCardView(tool: tool)

        case .notice(let level):
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: level == "error" ? "xmark.circle.fill" : (level == "warn" ? "exclamationmark.triangle.fill" : "info.circle"))
                    .foregroundStyle(level == "error" ? .red : (level == "warn" ? .orange : .secondary))
                Text(entry.text)
                    .font(.caption.monospaced())
                    .textSelection(.enabled)
                    .foregroundStyle(level == "error" ? .red : .primary)
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.secondary.opacity(0.08))
            .clipShape(RoundedRectangle(cornerRadius: 6))
        }
    }
}

private struct ToolCardView: View {
    let tool: ToolExecution
    @State private var expanded: Bool = false

    var statusColor: Color {
        switch tool.status {
        case "done": return .green
        case "error": return .red
        case "denied": return .orange
        default: return .accentColor
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                if tool.status == "running" {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: tool.status == "done" ? "checkmark.circle.fill" : (tool.status == "denied" ? "nosign" : "xmark.circle.fill"))
                        .foregroundStyle(statusColor)
                }
                Text(tool.name)
                    .font(.caption.monospaced().bold())
                    .foregroundStyle(statusColor)
                Text(tool.target)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer()
                if let ms = tool.durationMs {
                    Text(ms >= 1000 ? String(format: "%.1fs", Double(ms) / 1000.0) : "\(ms)ms")
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                }
                Button(expanded ? "Collapse" : "Expand") {
                    expanded.toggle()
                }
                .buttonStyle(.borderless)
                .font(.caption2)
            }

            if let diff = tool.diff, !diff.isEmpty {
                DiffBlockView(diff: diff, maxLines: expanded ? 200 : 18)
            } else if !tool.output.isEmpty {
                let lines = tool.output.components(separatedBy: .newlines)
                let shown = lines.prefix(expanded ? 120 : 6).joined(separator: "\n")
                Text(shown)
                    .font(.caption2.monospaced())
                    .foregroundStyle(tool.status == "error" ? .red : .secondary)
                    .textSelection(.enabled)
            }
        }
        .padding(10)
        .background(Color(nsColor: .textBackgroundColor).opacity(0.6))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(statusColor.opacity(0.35), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }
}

private struct DiffBlockView: View {
    let diff: String
    let maxLines: Int

    var body: some View {
        let lines = Array(diff.components(separatedBy: .newlines).prefix(maxLines))
        VStack(alignment: .leading, spacing: 1) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(line)
                    .font(.caption2.monospaced())
                    .foregroundStyle(
                        line.hasPrefix("+") && !line.hasPrefix("+++") ? Color.green :
                        line.hasPrefix("-") && !line.hasPrefix("---") ? Color.red :
                        line.hasPrefix("@@") ? Color.cyan : Color.secondary
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(6)
        .background(Color.black.opacity(0.18))
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .textSelection(.enabled)
    }
}

private struct LiveStreamView: View {
    let thinking: String
    let text: String
    let runningTools: [ToolExecution]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                ProgressView().controlSize(.small)
                Text("Anvil is working…")
                    .font(.caption).bold().foregroundStyle(.cyan)
            }
            if !thinking.isEmpty {
                Text(String(thinking.suffix(500)))
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
            }
            if !text.isEmpty {
                Text(text)
                    .textSelection(.enabled)
            }
            ForEach(runningTools) { tool in
                ToolCardView(tool: tool)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.cyan.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }
}

private struct ComposerView: View {
    @ObservedObject var client: AnvilClient
    @Binding var draft: String
    let onSend: () -> Void

    var body: some View {
        VStack(spacing: 6) {
            if let activity = client.statusActivity {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text(activity).font(.caption).foregroundStyle(.orange)
                    Spacer()
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                TextEditor(text: $draft)
                    .font(.body)
                    .frame(minHeight: 42, maxHeight: 120)
                    .scrollContentBackground(.hidden)
                    .padding(6)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .stroke(Color.secondary.opacity(0.3), lineWidth: 1)
                    )

                VStack(spacing: 6) {
                    if client.isBusy {
                        Button {
                            client.abort()
                        } label: {
                            Label("Stop", systemImage: "stop.fill")
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.red)
                        .keyboardShortcut(.cancelAction)
                    } else {
                        Button {
                            onSend()
                        } label: {
                            Label("Send", systemImage: "paperplane.fill")
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !client.isConnected)
                        .keyboardShortcut(.return, modifiers: .command)
                    }
                }
            }
        }
        .padding(12)
    }
}

private struct StatuslineBar: View {
    @ObservedObject var client: AnvilClient

    var body: some View {
        HStack(spacing: 12) {
            Text(client.workspacePath.replacingOccurrences(of: FileManager.default.homeDirectoryForCurrentUser.path, with: "~"))
                .foregroundStyle(.cyan)
                .lineLimit(1)
                .truncationMode(.middle)

            if let branch = client.gitBranch {
                Text("(\(branch))").foregroundStyle(.purple)
            }

            Spacer()

            Text("in:\(client.usageStats.inputTokens) out:\(client.usageStats.outputTokens)")
                .foregroundStyle(.secondary)

            Text("ctx:\(client.contextStats.percentUsed)%")
                .foregroundStyle(client.contextStats.percentUsed > 80 ? .orange : .secondary)

            if client.usageStats.costUsd > 0 {
                Text(String(format: "$%.4f", client.usageStats.costUsd))
                    .foregroundStyle(.secondary)
            }

            if client.tokensPerSec > 0 {
                Text("~\(client.tokensPerSec) tok/s")
                    .foregroundStyle(.secondary)
            }

            Text(client.nativeRustActive ? "rust" : "js")
                .foregroundStyle(client.nativeRustActive ? .green : .secondary)
                .bold()
        }
        .font(.caption.monospaced())
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(Color(nsColor: .windowBackgroundColor))
    }
}

private struct PermissionSheetView: View {
    let request: PermissionPrompt
    @ObservedObject var client: AnvilClient

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label("Permission Required: \(request.tool)", systemImage: "shield.lefthalf.filled")
                .font(.headline)
                .foregroundStyle(.orange)

            Text("Target: \(request.target)")
                .font(.callout.monospaced())

            ScrollView {
                Text(request.argsPretty)
                    .font(.caption.monospaced())
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(maxHeight: 160)
            .padding(8)
            .background(Color.secondary.opacity(0.1))
            .clipShape(RoundedRectangle(cornerRadius: 6))

            HStack {
                Button("Deny", role: .destructive) {
                    client.respondPermission(allowed: false, feedback: "User denied in macOS app")
                }
                Spacer()
                Button("Always (\(request.tool))") {
                    client.respondPermission(allowed: true, scope: "session")
                }
                Button("Always Pattern") {
                    client.respondPermission(allowed: true, scope: "pattern", pattern: request.target)
                }
                Button("Allow Once") {
                    client.respondPermission(allowed: true, scope: "once")
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(20)
        .frame(width: 520)
    }
}

private struct EmptyStateView: View {
    @ObservedObject var client: AnvilClient
    let onQuickCommand: (String) -> Void

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "hammer.circle.fill")
                .font(.system(size: 44))
                .foregroundStyle(.cyan)
            Text("Anvil — Local Agentic Harness")
                .font(.title2.bold())
            Text("Connected to \(client.activeModel) • \(client.nativeRustActive ? "Rust native core active" : "JS mode")")
                .font(.callout)
                .foregroundStyle(.secondary)
            HStack(spacing: 10) {
                Button("/status") { onQuickCommand("/status") }
                Button("/context") { onQuickCommand("/context") }
                Button("/tools") { onQuickCommand("/tools") }
                Button("/diff") { onQuickCommand("/diff") }
            }
            .buttonStyle(.bordered)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    }
}
