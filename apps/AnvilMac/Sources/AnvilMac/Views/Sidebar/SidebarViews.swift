import SwiftUI

// MARK: - Column 1: Projects Sidebar

struct ProjectsSidebarView: View {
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

struct SessionsColumnView: View {
    @ObservedObject var client: AnvilClient
    @State private var searchQuery: String = ""
    @State private var expandedSessionIds: Set<String> = []

    private static let relativeDateFormatter: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter
    }()

    private var activeProjectName: String {
        URL(fileURLWithPath: client.workspacePath).lastPathComponent
    }

    private var effectiveRunningIds: Set<String> {
        var set = client.runningSessionIds
        if client.isBusy && !client.sessionId.isEmpty {
            set.insert(client.sessionId)
        }
        return set
    }

    private var sessionTree: [SessionTreeNode] {
        SessionTreeBuilder.build(
            sessions: client.sessions,
            runningIds: effectiveRunningIds,
            searchQuery: searchQuery
        )
    }

    private var totalTopLevelCount: Int {
        client.sessions.filter { !$0.isSubagent && $0.parentSessionId == nil }.count
    }

    var body: some View {
        let nodes = sessionTree
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(activeProjectName)
                            .font(.headline)
                            .lineLimit(1)
                        HStack(spacing: 5) {
                            Text("\(totalTopLevelCount) session\(totalTopLevelCount == 1 ? "" : "s")")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                            if !effectiveRunningIds.isEmpty {
                                HStack(spacing: 3) {
                                    ProgressView()
                                        .controlSize(.mini)
                                        .scaleEffect(0.65)
                                        .frame(width: 10, height: 10)
                                    Text("\(effectiveRunningIds.count) active")
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                        }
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

            if nodes.isEmpty {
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
                    ForEach(nodes) { node in
                        let session = node.parent
                        let isActive = session.id == client.sessionId
                        let hasChildren = !node.children.isEmpty
                        let isExpanded = expandedSessionIds.contains(session.id) || !searchQuery.trimmingCharacters(in: .whitespaces).isEmpty
                        let isWorking = session.isRunning || node.hasRunningChild

                        VStack(alignment: .leading, spacing: 3) {
                            HStack(alignment: .top, spacing: 4) {
                                if hasChildren {
                                    Button {
                                        withAnimation(.easeInOut(duration: 0.14)) {
                                            if expandedSessionIds.contains(session.id) {
                                                expandedSessionIds.remove(session.id)
                                            } else {
                                                expandedSessionIds.insert(session.id)
                                            }
                                        }
                                    } label: {
                                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                            .font(.system(size: 9, weight: .semibold))
                                            .foregroundStyle(Color.secondary)
                                            .frame(width: 14, height: 18)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .help(isExpanded ? "Collapse sub-sessions" : "Expand \(node.children.count) sub-session(s)")
                                }

                                Button {
                                    if !isActive {
                                        client.switchSession(session.id)
                                    }
                                } label: {
                                    VStack(alignment: .leading, spacing: 4) {
                                        HStack(alignment: .center, spacing: 5) {
                                            if isWorking {
                                                ProgressView()
                                                    .controlSize(.mini)
                                                    .scaleEffect(0.72)
                                                    .frame(width: 12, height: 12)
                                                    .help("Session is actively working")
                                            }
                                            Text(session.title)
                                                .font(.callout)
                                                .fontWeight(isActive ? .semibold : .regular)
                                                .foregroundStyle(isActive ? Color.primary : Color.primary.opacity(0.85))
                                                .lineLimit(2)
                                            Spacer(minLength: 2)
                                            if hasChildren {
                                                HStack(spacing: 2) {
                                                    Image(systemName: "arrow.branch")
                                                        .font(.system(size: 8, weight: .semibold))
                                                    Text("\(node.children.count)")
                                                        .font(.system(size: 9, weight: .semibold, design: .monospaced))
                                                }
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background((node.hasRunningChild ? Color.accentColor : Color.secondary).opacity(0.16))
                                                .foregroundStyle(node.hasRunningChild ? Color.accentColor : Color.secondary)
                                                .clipShape(Capsule())
                                            }
                                        }

                                        HStack(spacing: 6) {
                                            Text("\(session.messageCount) msg\(session.messageCount == 1 ? "" : "s")")
                                                .font(.caption2)
                                                .foregroundStyle(Color.secondary)
                                            Text("•")
                                                .font(.caption2)
                                                .foregroundStyle(Color.secondary.opacity(0.6))
                                            Text(Self.relativeDateFormatter.localizedString(for: session.updatedAt, relativeTo: Date()))
                                                .font(.caption2)
                                                .foregroundStyle(Color.secondary)
                                            if isWorking {
                                                Text("•")
                                                    .font(.caption2)
                                                    .foregroundStyle(Color.secondary.opacity(0.6))
                                                Text("Working")
                                                    .font(.system(size: 10, weight: .medium))
                                                    .foregroundStyle(Color.accentColor)
                                            }
                                            Spacer()
                                        }

                                        if let shortModel = session.shortModelLabel {
                                            HStack(spacing: 4) {
                                                Image(systemName: "pin.fill")
                                                    .font(.system(size: 8))
                                                Text(shortModel)
                                                    .font(.system(size: 10, design: .monospaced))
                                                    .lineLimit(1)
                                            }
                                            .foregroundStyle(isActive ? Color.accentColor : Color.secondary)
                                        }
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(!client.isConnected || client.isBusy)
                            }
                            .padding(.vertical, 6)
                            .padding(.horizontal, 8)
                            .background(
                                RoundedRectangle(cornerRadius: 6)
                                    .fill(isActive ? Color.accentColor.opacity(0.15) : Color.clear)
                            )
                            .contextMenu {
                                sessionContextMenu(for: session)
                            }

                            // Collapsible child sub-sessions created by subagents
                            if hasChildren && isExpanded {
                                VStack(alignment: .leading, spacing: 3) {
                                    ForEach(node.children) { sub in
                                        let subActive = sub.id == client.sessionId
                                        Button {
                                            if !subActive {
                                                client.switchSession(sub.id)
                                            }
                                        } label: {
                                            HStack(alignment: .top, spacing: 6) {
                                                RoundedRectangle(cornerRadius: 1)
                                                    .fill(sub.isRunning ? Color.accentColor : Color.secondary.opacity(0.32))
                                                    .frame(width: 2)
                                                    .padding(.vertical, 2)

                                                VStack(alignment: .leading, spacing: 3) {
                                                    HStack(spacing: 5) {
                                                        if sub.isRunning {
                                                            ProgressView()
                                                                .controlSize(.mini)
                                                                .scaleEffect(0.7)
                                                                .frame(width: 11, height: 11)
                                                                .help("Subagent is actively working")
                                                        } else {
                                                            Image(systemName: "arrow.turn.down.right")
                                                                .font(.system(size: 9))
                                                                .foregroundStyle(Color.secondary)
                                                        }

                                                        if let agentName = sub.agent, !agentName.isEmpty {
                                                            Text(agentName.uppercased())
                                                                .font(.system(size: 8, weight: .bold, design: .monospaced))
                                                                .padding(.horizontal, 4)
                                                                .padding(.vertical, 1)
                                                                .background(Color.purple.opacity(0.16))
                                                                .foregroundStyle(Color.purple)
                                                                .clipShape(Capsule())
                                                        }

                                                        Text(sub.title)
                                                            .font(.caption)
                                                            .fontWeight(subActive ? .semibold : .regular)
                                                            .foregroundStyle(subActive ? Color.primary : Color.primary.opacity(0.85))
                                                            .lineLimit(1)
                                                            .truncationMode(.tail)
                                                        Spacer(minLength: 2)
                                                    }

                                                    HStack(spacing: 5) {
                                                        Text("\(sub.messageCount) msg\(sub.messageCount == 1 ? "" : "s")")
                                                            .font(.system(size: 10))
                                                            .foregroundStyle(Color.secondary)
                                                        Text("•")
                                                            .font(.system(size: 10))
                                                            .foregroundStyle(Color.secondary.opacity(0.6))
                                                        Text(sub.isRunning ? "Running…" : Self.relativeDateFormatter.localizedString(for: sub.updatedAt, relativeTo: Date()))
                                                            .font(.system(size: 10))
                                                            .foregroundStyle(sub.isRunning ? Color.accentColor : Color.secondary)
                                                        Spacer()
                                                    }
                                                }
                                            }
                                            .padding(.vertical, 5)
                                            .padding(.horizontal, 7)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .background(
                                                RoundedRectangle(cornerRadius: 6)
                                                    .fill(subActive ? Color.accentColor.opacity(0.14) : Color.secondary.opacity(0.05))
                                            )
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(!client.isConnected || client.isBusy)
                                        .contextMenu {
                                            sessionContextMenu(for: sub)
                                        }
                                    }
                                }
                                .padding(.leading, 14)
                            }
                        }
                        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
                    }
                }
                .listStyle(.inset)
            }
        }
        .onChange(of: client.runningSessionIds) { _, running in
            // Auto-expand any parent session whose child sub-session starts running
            for sub in client.sessions where running.contains(sub.id) {
                if let pid = sub.parentSessionId {
                    expandedSessionIds.insert(pid)
                }
            }
        }
        .onChange(of: client.sessionId) { _, activeId in
            if let current = client.sessions.first(where: { $0.id == activeId }),
               let pid = current.parentSessionId {
                expandedSessionIds.insert(pid)
            }
        }
    }

    @ViewBuilder
    private func sessionContextMenu(for session: SessionItem) -> some View {
        if let sticky = session.model {
            Button("Resume with \(session.shortModelLabel ?? sticky)") {
                client.switchSession(session.id)
            }
        }
        Menu("Resume with Different Model…") {
            let grouped = Dictionary(grouping: client.discoveredModels, by: { $0.provider })
            ForEach(grouped.keys.sorted(), id: \.self) { provider in
                Menu(provider.capitalized) {
                    ForEach(grouped[provider] ?? []) { m in
                        Button(m.name) {
                            client.switchSession(session.id, overrideModel: m.id)
                        }
                    }
                }
            }
        }
        Divider()
        Button("Delete Session", role: .destructive) {
            client.deleteSession(session.id)
        }
    }
}
