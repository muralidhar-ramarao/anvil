import SwiftUI
import UniformTypeIdentifiers

private enum ActiveManagerModal: String, Identifiable {
    case agentsList
    case agentsWizard
    case mcpList
    case mcpEditor
    var id: String { rawValue }
}

struct ContentView: View {
    @ObservedObject var client: AnvilClient
    @State private var draftPrompt: String = ""
    @State private var showThinking: Bool = true
    @State private var showContextPopover: Bool = false
    @State private var showMcpPopover: Bool = false
    @State private var activeModal: ActiveManagerModal? = nil
    @State private var columnVisibility: NavigationSplitViewVisibility = .all

    var body: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            ProjectsSidebarView(client: client)
                .navigationSplitViewColumnWidth(min: 190, ideal: 220, max: 280)
        } content: {
            SessionsColumnView(client: client)
                .navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 320)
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

                // Composer bar with Upload, Agent, Model, Effort, and MCP dropdowns at the bottom of the input
                ComposerView(
                    client: client,
                    draft: $draftPrompt,
                    onSend: {
                        let text = draftPrompt
                        draftPrompt = ""
                        client.sendUserInput(text)
                    },
                    onOpenAgents: { wizard in
                        activeModal = wizard ? .agentsWizard : .agentsList
                    },
                    onOpenMcp: { editor in
                        activeModal = editor ? .mcpEditor : .mcpList
                    }
                )

                Divider()

                // Bottom Statusline (cwd, git branch, tokens, context %, cost, tok/s, Rust/JS)
                StatuslineBar(client: client)
            }
            .toolbar {
                ToolbarItemGroup(placement: .automatic) {
                    // Execution mode segmented picker (BUILD / PLAN)
                    Picker("Mode", selection: Binding(
                        get: { client.activeMode },
                        set: { client.selectMode($0) }
                    )) {
                        ForEach(client.modes.filter { $0.name != "explore" }) { m in
                            Text(m.badge).tag(m.name)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 136)
                    .disabled(!client.isConnected || client.isBusy)

                    // Context Window popover button (moved out of sidebar)
                    Button {
                        showContextPopover.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "gauge.medium")
                                .foregroundStyle(client.contextStats.percentUsed > 80 ? .orange : .secondary)
                            Text("\(client.contextStats.percentUsed)%")
                                .font(.caption.monospaced())
                        }
                    }
                    .help("Context window usage & compaction")
                    .popover(isPresented: $showContextPopover, arrowEdge: .bottom) {
                        ContextPopoverView(client: client, isPresented: $showContextPopover)
                    }

                    // MCP Servers popover button (moved out of sidebar)
                    Button {
                        showMcpPopover.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(mcpStatusColor)
                                .frame(width: 7, height: 7)
                            Text("MCP")
                                .font(.caption)
                            if !client.mcpServers.isEmpty {
                                Text("\(client.mcpServers.count)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .help("MCP servers status & management")
                    .popover(isPresented: $showMcpPopover, arrowEdge: .bottom) {
                        McpPopoverView(client: client) {
                            showMcpPopover = false
                            activeModal = .mcpList
                        }
                    }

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
        .sheet(item: $activeModal) { modal in
            switch modal {
            case .agentsList:
                AgentsSheetView(client: client, startInWizard: false)
            case .agentsWizard:
                AgentsSheetView(client: client, startInWizard: true)
            case .mcpList:
                McpSheetView(client: client, startInEditor: false)
            case .mcpEditor:
                McpSheetView(client: client, startInEditor: true)
            }
        }
        .onAppear {
            if !client.isConnected {
                client.connect()
            }
        }
    }

    private var mcpStatusColor: Color {
        if client.mcpServers.isEmpty { return .secondary }
        if client.mcpServers.contains(where: { $0.status == "error" }) { return .red }
        if client.mcpServers.allSatisfy({ $0.status == "connected" }) { return .green }
        return .orange
    }
}

// MARK: - Column 1: Projects Sidebar

private struct ProjectsSidebarView: View {
    @ObservedObject var client: AnvilClient

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Projects")
                    .font(.headline)
                Spacer()
                Button {
                    client.addProjectFolder()
                } label: {
                    Image(systemName: "folder.badge.plus")
                }
                .buttonStyle(.borderless)
                .help("Add Project Folder (⇧⌘O)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            Divider()

            List {
                ForEach(client.projects) { project in
                    let isSelected = project.path == client.workspacePath
                    Button {
                        client.selectProject(project)
                    } label: {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: isSelected ? "folder.fill" : "folder")
                                .foregroundStyle(isSelected ? Color.accentColor : Color.secondary)
                                .padding(.top, 2)

                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 4) {
                                    Text(project.name)
                                        .font(.callout)
                                        .fontWeight(isSelected ? .semibold : .regular)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if isSelected {
                                        Circle()
                                            .fill(client.isConnected ? Color.green : Color.orange)
                                            .frame(width: 6, height: 6)
                                    }
                                }
                                Text(project.displayPath)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)

                                if isSelected, let branch = client.gitBranch {
                                    Label(branch, systemImage: "arrow.triangle.branch")
                                        .font(.caption2)
                                        .foregroundStyle(.purple)
                                        .lineLimit(1)
                                        .padding(.top, 1)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                        .padding(.horizontal, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 6)
                                .fill(isSelected ? Color.accentColor.opacity(0.14) : Color.clear)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
                    .contextMenu {
                        Button("Reveal in Finder") {
                            client.revealProjectInFinder(project)
                        }
                        if client.projects.count > 1 {
                            Divider()
                            Button("Remove from Projects", role: .destructive) {
                                client.removeProject(project)
                            }
                        }
                    }
                }
            }
            .listStyle(.sidebar)

            Divider()

            Button {
                client.addProjectFolder()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "plus.circle")
                    Text("Add Project…")
                    Spacer()
                }
                .font(.callout)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }
}

// MARK: - Column 2: Per-Project Sessions Column

private struct SessionsColumnView: View {
    @ObservedObject var client: AnvilClient
    @State private var searchQuery: String = ""

    private var activeProjectName: String {
        URL(fileURLWithPath: client.workspacePath).lastPathComponent
    }

    private var filteredSessions: [SessionItem] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return client.sessions }
        return client.sessions.filter { $0.title.lowercased().contains(q) }
    }

    var body: some View {
        VStack(spacing: 0) {
            // Header: selected project & New Session button
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(activeProjectName)
                            .font(.headline)
                            .lineLimit(1)
                        Text("\(client.sessions.count) session\(client.sessions.count == 1 ? "" : "s")")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button {
                        client.switchSession(nil)
                    } label: {
                        Label("New", systemImage: "square.and.pencil")
                            .font(.caption)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(!client.isConnected || client.isBusy)
                    .help("Create a new session in \(activeProjectName) (⌘N)")
                }

                if client.sessions.count > 3 {
                    HStack(spacing: 6) {
                        Image(systemName: "magnifyingglass")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        TextField("Filter sessions…", text: $searchQuery)
                            .textFieldStyle(.plain)
                            .font(.caption)
                        if !searchQuery.isEmpty {
                            Button {
                                searchQuery = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6)
                            .stroke(Color.secondary.opacity(0.22), lineWidth: 1)
                    )
                }
            }
            .padding(10)

            Divider()

            if filteredSessions.isEmpty {
                VStack(spacing: 10) {
                    Spacer()
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 28))
                        .foregroundStyle(.secondary.opacity(0.6))
                    Text(client.sessions.isEmpty ? "No sessions yet" : "No matching sessions")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    if client.sessions.isEmpty {
                        Button {
                            client.switchSession(nil)
                        } label: {
                            Label("New Session", systemImage: "plus.bubble")
                        }
                        .buttonStyle(.bordered)
                        .disabled(!client.isConnected)
                    }
                    Spacer()
                }
                .padding()
                .frame(maxWidth: .infinity)
            } else {
                List {
                    ForEach(filteredSessions) { session in
                        let isActive = session.id == client.sessionId
                        Button {
                            if !isActive {
                                client.switchSession(session.id)
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(session.title)
                                    .font(.callout)
                                    .fontWeight(isActive ? .semibold : .regular)
                                    .foregroundStyle(isActive ? Color.primary : Color.primary.opacity(0.85))
                                    .lineLimit(2)

                                HStack(spacing: 6) {
                                    Text("\(session.messageCount) msg\(session.messageCount == 1 ? "" : "s")")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                    Text("•")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary.opacity(0.6))
                                    Text(relativeDate(session.updatedAt))
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                    Spacer()
                                }
                            }
                            .padding(.vertical, 6)
                            .padding(.horizontal, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 6)
                                    .fill(isActive ? Color.accentColor.opacity(0.15) : Color.clear)
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!client.isConnected || client.isBusy)
                        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
                        .contextMenu {
                            Button("Delete Session", role: .destructive) {
                                client.deleteSession(session.id)
                            }
                        }
                    }
                }
                .listStyle(.inset)
            }
        }
    }

    private func relativeDate(_ date: Date) -> String {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}

// MARK: - Toolbar Popovers (Context & MCP)

private struct ContextPopoverView: View {
    @ObservedObject var client: AnvilClient
    @Binding var isPresented: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Context Window", systemImage: "gauge.medium")
                    .font(.headline)
                Spacer()
                Text("\(client.contextStats.percentUsed)%")
                    .font(.callout.monospaced().bold())
                    .foregroundStyle(client.contextStats.percentUsed > 80 ? .orange : .accentColor)
            }

            ProgressView(value: Double(client.contextStats.percentUsed), total: 100)
                .tint(client.contextStats.percentUsed > 80 ? .orange : .accentColor)

            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("Estimated used").foregroundStyle(.secondary)
                    Spacer()
                    Text("\(client.contextStats.totalEstimatedTokens / 1000)k / \(client.contextStats.contextWindow / 1000)k")
                        .monospaced()
                }
                HStack {
                    Text("System prompt").foregroundStyle(.secondary)
                    Spacer()
                    Text("\(client.contextStats.systemPromptTokens) tok").monospaced()
                }
                HStack {
                    Text("Active tools (\(client.contextStats.toolSchemasCount))").foregroundStyle(.secondary)
                    Spacer()
                    Text("\(client.contextStats.toolSchemasTokens) tok").monospaced()
                }
            }
            .font(.caption)

            Divider()

            HStack {
                Button("Inspect (/context)") {
                    isPresented = false
                    client.sendUserInput("/context")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!client.isConnected)

                Spacer()

                Button("Compact") {
                    isPresented = false
                    client.sendUserInput("/compact")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!client.isConnected || client.isBusy)
            }
        }
        .padding(14)
        .frame(width: 270)
    }
}

private struct McpPopoverView: View {
    @ObservedObject var client: AnvilClient
    let onManage: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("MCP Servers", systemImage: "network")
                    .font(.headline)
                Spacer()
                Button("Manage…") {
                    onManage()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)

                Button {
                    client.reloadMcp()
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!client.isConnected)
                .help("Reload all MCP servers")
            }

            Divider()

            if client.mcpServers.isEmpty {
                Text("No MCP servers configured for this project.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 6)
            } else {
                ForEach(client.mcpServers) { srv in
                    HStack(alignment: .top, spacing: 8) {
                        Circle()
                            .fill(srv.status == "connected" ? Color.green : (srv.status == "error" ? Color.red : Color.orange))
                            .frame(width: 8, height: 8)
                            .padding(.top, 4)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(srv.name).font(.callout).bold()
                            Text("\(srv.toolCount) tools • \(srv.resourceCount) resources")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                            if let err = srv.error, !err.isEmpty {
                                Text(err)
                                    .font(.caption2)
                                    .foregroundStyle(.red)
                                    .lineLimit(2)
                            }
                        }
                    }
                }
            }
        }
        .padding(14)
        .frame(width: 280)
    }
}

// MARK: - Conversation Entries

private struct EntryRowView: View {
    let entry: ChatEntry
    let showThinking: Bool

    var body: some View {
        switch entry.kind {
        case .user(let agent, let attachments):
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text("You").font(.caption).bold().foregroundStyle(.blue)
                    Text(agent.uppercased())
                        .font(.caption2)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.blue.opacity(0.15))
                        .clipShape(Capsule())
                }
                if !attachments.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(Array(attachments.enumerated()), id: \.offset) { _, name in
                                HStack(spacing: 4) {
                                    Image(systemName: "paperclip")
                                        .font(.caption2)
                                    Text(name)
                                        .font(.caption2.monospaced())
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 6)
                                .padding(.vertical, 3)
                                .background(Color.blue.opacity(0.12))
                                .clipShape(Capsule())
                            }
                        }
                    }
                }
                if !entry.text.isEmpty {
                    Text(entry.text)
                        .textSelection(.enabled)
                }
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

// MARK: - Rich Prompt Composer (with Model, Effort & Upload Bar Below Input)

private struct ComposerView: View {
    @ObservedObject var client: AnvilClient
    @Binding var draft: String
    let onSend: () -> Void
    let onOpenAgents: (Bool) -> Void
    let onOpenMcp: (Bool) -> Void
    @State private var isDropTargeted: Bool = false

    private var canSend: Bool {
        client.isConnected && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !client.pendingAttachments.isEmpty)
    }

    private var compactModelLabel: String {
        let parts = client.activeModel.split(separator: "/", maxSplits: 1)
        if parts.count == 2 {
            return String(parts[1])
        }
        return client.activeModel
    }

    private var activeModeSummary: ModeSummary? {
        client.modes.first(where: { $0.name == client.activeMode })
    }

    private var activeAgentSummary: AgentSummary? {
        client.agents.first(where: { $0.name == client.activeAgent })
    }

    private var composerMcpDotColor: Color {
        if client.mcpServers.isEmpty { return .secondary }
        if client.mcpServers.contains(where: { $0.status == "error" }) { return .red }
        if client.mcpServers.contains(where: { $0.status == "connected" }) { return .green }
        return .orange
    }

    private var composerMcpLabel: String {
        if client.mcpServers.isEmpty { return "MCP" }
        let connected = client.mcpServers.filter { $0.status == "connected" }.count
        return "MCP \(connected)/\(client.mcpServers.count)"
    }

    var body: some View {
        VStack(spacing: 6) {
            if let activity = client.statusActivity {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text(activity).font(.caption).foregroundStyle(.orange)
                    Spacer()
                }
            }

            VStack(spacing: 0) {
                // Pending file/image attachment chips
                if !client.pendingAttachments.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(client.pendingAttachments) { att in
                                HStack(spacing: 5) {
                                    Image(systemName: att.kind == .image ? "photo" : "doc.text")
                                        .font(.caption2)
                                        .foregroundStyle(att.kind == .image ? .purple : .cyan)
                                    Text(att.name)
                                        .font(.caption.monospaced())
                                        .lineLimit(1)
                                    Text(att.sizeLabel)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                    Button {
                                        client.removeAttachment(att.id)
                                    } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Color.secondary.opacity(0.12))
                                .clipShape(Capsule())
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.top, 8)
                        .padding(.bottom, 4)
                    }
                }

                // Multiline prompt input
                ZStack(alignment: .topLeading) {
                    if draft.isEmpty {
                        Text("Ask Anvil anything… (⌘↩ to send, / for commands, @file or drop files)")
                            .font(.body)
                            .foregroundStyle(.secondary.opacity(0.6))
                            .padding(.horizontal, 11)
                            .padding(.vertical, 9)
                            .allowsHitTesting(false)
                    }

                    TextEditor(text: $draft)
                        .font(.body)
                        .frame(minHeight: 46, maxHeight: 140)
                        .scrollContentBackground(.hidden)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                }

                Divider()
                    .opacity(0.6)

                // Bottom control bar: Upload, Agent, Model, Effort, MCP, Send/Stop
                HStack(spacing: 6) {
                    // Upload / Attach menu
                    Menu {
                        Button {
                            client.attachFiles()
                        } label: {
                            Label("Upload Files or Images…", systemImage: "doc.badge.plus")
                        }

                        Button {
                            client.attachImageFromClipboard()
                        } label: {
                            Label("Paste Image from Clipboard", systemImage: "clipboard")
                        }

                        Divider()

                        Button {
                            draft.append(draft.isEmpty || draft.hasSuffix(" ") ? "@" : " @")
                        } label: {
                            Label("Insert @file Reference", systemImage: "at")
                        }

                        Button {
                            draft.append(draft.isEmpty || draft.hasSuffix(" ") ? "/" : " /")
                        } label: {
                            Label("Insert /slash Command", systemImage: "command")
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "paperclip")
                            if !client.pendingAttachments.isEmpty {
                                Text("\(client.pendingAttachments.count)")
                                    .font(.caption2.monospaced())
                            }
                        }
                        .font(.callout)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                        .background(Color.secondary.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .disabled(!client.isConnected)
                    .help("Attach files, images, or clipboard screenshots")

                    // Execution Mode dropdown (BUILD / PLAN / EXPLORE)
                    Menu {
                        Picker("Mode", selection: Binding(
                            get: { client.activeMode },
                            set: { client.selectMode($0) }
                        )) {
                            ForEach(client.modes) { m in
                                Label(
                                    m.description.isEmpty ? m.badge : "\(m.badge) — \(m.description)",
                                    systemImage: modeIcon(m.name)
                                )
                                .tag(m.name)
                            }
                        }
                        .pickerStyle(.inline)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: modeIcon(client.activeMode))
                                .font(.caption2)
                                .foregroundStyle(modeColor(client.activeMode))
                            Text(activeModeSummary?.badge ?? client.activeMode.uppercased())
                                .font(.caption.bold())
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(Color.secondary.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .disabled(!client.isConnected || client.isBusy)
                    .help("Execution mode (\(client.activeMode.uppercased()))")

                    // Agent selector dropdown (DEFAULT ReAct Loop Engineer + custom agents + Add/Manage)
                    Menu {
                        Picker("Agent", selection: Binding(
                            get: { client.activeAgent },
                            set: { client.selectAgent($0) }
                        )) {
                            ForEach(client.agents) { ag in
                                Label(
                                    ag.description.isEmpty ? ag.badge : "\(ag.badge) — \(ag.description)",
                                    systemImage: ag.name == "default" ? "sparkles" : (ag.readOnly ? "eye" : "person.crop.circle")
                                )
                                .tag(ag.name)
                            }
                        }
                        .pickerStyle(.inline)

                        Divider()

                        Button {
                            onOpenAgents(true)
                        } label: {
                            Label("Add New Agent…", systemImage: "plus.circle")
                        }

                        Button {
                            onOpenAgents(false)
                        } label: {
                            Label("Manage Agents…", systemImage: "slider.horizontal.3")
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: client.activeAgent == "default" ? "sparkles" : "person.crop.circle")
                                .font(.caption2)
                                .foregroundStyle(client.activeAgent == "default" ? Color.purple : Color.cyan)
                            Text(activeAgentSummary?.badge ?? client.activeAgent.uppercased())
                                .font(.caption.bold())
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(Color.secondary.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .disabled(!client.isConnected || client.isBusy)
                    .help("Select or manage agents (\(client.activeAgent))")

                    // Model dropdown
                    Menu {
                        if client.discoveredModels.isEmpty {
                            Text(client.activeModel)
                        } else {
                            ForEach(client.discoveredModels.prefix(35)) { m in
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
                        }
                        Divider()
                        Button {
                            client.refreshModels()
                        } label: {
                            Label("Refresh Local & Cloud Models", systemImage: "arrow.clockwise")
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "cpu")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Text(compactModelLabel)
                                .font(.caption)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .frame(maxWidth: 165, alignment: .leading)
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(Color.secondary.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .disabled(!client.isConnected || client.isBusy)
                    .help("Model: \(client.activeModel)")

                    // Effort level dropdown
                    Menu {
                        Picker("Effort Level", selection: Binding(
                            get: { client.effortLevel },
                            set: { client.selectEffort($0) }
                        )) {
                            ForEach(EffortLevel.allCases) { level in
                                Label("\(level.label) — \(level.subtitle)", systemImage: level.icon)
                                    .tag(level)
                            }
                        }
                        .pickerStyle(.inline)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: client.effortLevel.icon)
                                .font(.caption)
                                .foregroundStyle(effortColor(client.effortLevel))
                            Text(client.effortLevel.shortLabel)
                                .font(.caption)
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(Color.secondary.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .disabled(!client.isConnected || client.isBusy)
                    .help("Reasoning effort: \(client.effortLevel.subtitle)")

                    // MCP servers selector dropdown (connect / disconnect / add / manage)
                    Menu {
                        if client.mcpServers.isEmpty {
                            Text("No MCP servers configured")
                        } else {
                            ForEach(client.mcpServers) { srv in
                                Button {
                                    client.toggleMcpServer(srv)
                                } label: {
                                    let enabledTools = srv.tools.filter(\.enabled).count
                                    let stateTag = srv.status == "connected"
                                        ? "✓ \(srv.name) (\(enabledTools)/\(srv.toolCount) tools)"
                                        : (srv.status == "error" ? "✗ \(srv.name) (error)" : "○ \(srv.name) (off)")
                                    Text(stateTag)
                                }
                            }
                        }
                        Divider()
                        Button {
                            onOpenMcp(true)
                        } label: {
                            Label("Add MCP Server (JSON)…", systemImage: "plus.circle")
                        }
                        Button {
                            onOpenMcp(false)
                        } label: {
                            Label("Manage MCP Servers & Tools…", systemImage: "slider.horizontal.3")
                        }
                        Divider()
                        Button {
                            client.reloadMcp()
                        } label: {
                            Label("Reload All MCP Servers", systemImage: "arrow.clockwise")
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(composerMcpDotColor)
                                .frame(width: 6, height: 6)
                            Text(composerMcpLabel)
                                .font(.caption)
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(Color.secondary.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .disabled(!client.isConnected)
                    .help("Toggle or reload MCP servers")

                    Spacer()

                    if client.isBusy {
                        Button {
                            client.abort()
                        } label: {
                            Label("Stop", systemImage: "stop.fill")
                                .font(.caption.bold())
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .tint(.red)
                        .keyboardShortcut(.cancelAction)
                    } else {
                        Button {
                            onSend()
                        } label: {
                            Label("Send", systemImage: "arrow.up.circle.fill")
                                .font(.caption.bold())
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(!canSend)
                        .keyboardShortcut(.return, modifiers: .command)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
            }
            .background(Color(nsColor: .textBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .stroke(isDropTargeted ? Color.accentColor : Color.secondary.opacity(0.28), lineWidth: isDropTargeted ? 2 : 1)
            )
            .onDrop(of: [UTType.fileURL], isTargeted: $isDropTargeted) { providers in
                for provider in providers {
                    provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                        if let data = item as? Data,
                           let url = URL(dataRepresentation: data, relativeTo: nil) {
                            Task { @MainActor in
                                client.addAttachment(from: url)
                            }
                        } else if let url = item as? URL {
                            Task { @MainActor in
                                client.addAttachment(from: url)
                            }
                        }
                    }
                }
                return true
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private func modeIcon(_ mode: String) -> String {
        switch mode {
        case "plan": return "doc.text.magnifyingglass"
        case "explore": return "binoculars"
        default: return "hammer"
        }
    }

    private func modeColor(_ mode: String) -> Color {
        switch mode {
        case "plan": return .orange
        case "explore": return .cyan
        default: return .green
        }
    }

    private func effortColor(_ level: EffortLevel) -> Color {
        switch level {
        case .off: return .secondary
        case .low: return .green
        case .medium: return .blue
        case .high: return .purple
        }
    }
}

// MARK: - Bottom Statusline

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

// MARK: - Permission Sheet & Empty State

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
            Text("Anvil — \(URL(fileURLWithPath: client.workspacePath).lastPathComponent)")
                .font(.title2.bold())
            Text("\(client.activeMode.uppercased()) • \(client.activeAgent.uppercased()) • \(client.activeModel) • Effort: \(client.effortLevel.label) • \(client.nativeRustActive ? "Rust native core" : "JS mode")")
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
