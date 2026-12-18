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
    @State private var seenSubSessionIds: Set<String> = []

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
            permissionWaitingIds: client.permissionWaitingSessionIds,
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
                        SessionTreeRowView(
                            node: node,
                            client: client,
                            isExpanded: expandedSessionIds.contains(node.parent.id)
                                || !searchQuery.trimmingCharacters(in: .whitespaces).isEmpty,
                            onToggleExpand: {
                                withAnimation(.easeInOut(duration: 0.14)) {
                                    if expandedSessionIds.contains(node.parent.id) {
                                        expandedSessionIds.remove(node.parent.id)
                                    } else {
                                        expandedSessionIds.insert(node.parent.id)
                                    }
                                }
                            },
                            relativeDate: { date in
                                Self.relativeDateFormatter.localizedString(for: date, relativeTo: Date())
                            },
                            contextMenuBuilder: { session in
                                AnyView(sessionContextMenu(for: session))
                            }
                        )
                        .listRowInsets(EdgeInsets(top: 1, leading: 6, bottom: 1, trailing: 6))
                        .listRowSeparator(.hidden)
                    }
                }
                .listStyle(.plain)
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
        .onChange(of: client.permissionWaitingSessionIds) { _, waiting in
            // Auto-expand parent when a child sub-session needs permission approval
            for sub in client.sessions where waiting.contains(sub.id) {
                if let pid = sub.parentSessionId {
                    expandedSessionIds.insert(pid)
                }
            }
        }
        .onChange(of: client.sessions) { _, updated in
            // Auto-expand parent when a newly spawned child sub-session appears under the active session
            for sub in updated {
                guard let pid = sub.parentSessionId else { continue }
                if !seenSubSessionIds.contains(sub.id) {
                    seenSubSessionIds.insert(sub.id)
                    if pid == client.sessionId || sub.isRunning {
                        expandedSessionIds.insert(pid)
                    }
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

private struct SessionTreeRowView: View {
    let node: SessionTreeNode
    @ObservedObject var client: AnvilClient
    let isExpanded: Bool
    let onToggleExpand: () -> Void
    let relativeDate: (Date) -> String
    let contextMenuBuilder: (SessionItem) -> AnyView

    @State private var hoveredRowId: String? = nil

    var body: some View {
        let session = node.parent
        let isActive = session.id == client.sessionId
        let hasChildren = !node.children.isEmpty
        let isWorking = session.isRunning || node.hasRunningChild
        let needsAttention = session.needsPermission || (!isExpanded && node.hasChildNeedingPermission)
        let isHovered = hoveredRowId == session.id

        VStack(alignment: .leading, spacing: 2) {
            // Compact single-line parent row
            HStack(spacing: 6) {
                if hasChildren {
                    Button(action: onToggleExpand) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Color.secondary)
                            .frame(width: 14, height: 18)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(isExpanded ? "Collapse sub-sessions" : "Expand \(node.children.count) sub-sessions")
                } else {
                    Spacer()
                        .frame(width: 14)
                }

                if needsAttention {
                    Image(systemName: "exclamationmark.shield.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Color.orange)
                        .frame(width: 13, height: 13)
                        .help("Waiting for permission approval")
                } else if isWorking {
                    ProgressView()
                        .controlSize(.mini)
                        .scaleEffect(0.72)
                        .frame(width: 13, height: 13)
                        .help("Session is actively working")
                }

                Button {
                    if client.isConnected && !isActive {
                        client.switchSession(session.id)
                    }
                } label: {
                    Text(session.title)
                        .font(.callout)
                        .fontWeight((isActive || isWorking || needsAttention) ? .medium : .regular)
                        .foregroundStyle((isActive || isWorking || needsAttention) ? Color(nsColor: .labelColor) : Color.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if isHovered || isActive {
                    Menu {
                        contextMenuBuilder(session)
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Color.secondary)
                            .frame(width: 18, height: 18)
                            .contentShape(Rectangle())
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                } else if hasChildren {
                    HStack(spacing: 3) {
                        Image(systemName: "point.3.connected.trianglepath.dotted")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Color.purple)
                        Text("\(node.children.count)")
                            .font(.caption)
                            .foregroundStyle(Color.secondary)
                    }
                    .onTapGesture(perform: onToggleExpand)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: 7)
                    .fill(isActive ? Color.primary.opacity(0.09) : (isHovered ? Color.primary.opacity(0.04) : Color.clear))
            )
            .help(tooltip(for: session))
            .onHover { hovering in
                hoveredRowId = hovering ? session.id : (hoveredRowId == session.id ? nil : hoveredRowId)
            }
            .contextMenu {
                contextMenuBuilder(session)
            }

            // Continuous thin left vertical guide + clean indented child sub-session rows
            if hasChildren && isExpanded {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(node.children) { sub in
                        let subActive = sub.id == client.sessionId
                        let subHovered = hoveredRowId == sub.id
                        let subTitle = formattedSubTitle(sub)

                        HStack(spacing: 6) {
                            if sub.needsPermission {
                                Image(systemName: "exclamationmark.shield.fill")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(Color.orange)
                                    .frame(width: 12, height: 12)
                                    .help("Subagent is waiting for your permission approval — click to open")
                            } else if sub.isRunning {
                                ProgressView()
                                    .controlSize(.mini)
                                    .scaleEffect(0.68)
                                    .frame(width: 12, height: 12)
                                    .help("Subagent is actively working")
                            }

                            Button {
                                if client.isConnected && !subActive {
                                    client.switchSession(sub.id)
                                }
                            } label: {
                                Text(subTitle)
                                    .font(.callout)
                                    .fontWeight((subActive || sub.isRunning || sub.needsPermission) ? .medium : .regular)
                                    .foregroundStyle((subActive || sub.isRunning || sub.needsPermission) ? Color(nsColor: .labelColor) : Color.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if subHovered || subActive {
                                Menu {
                                    contextMenuBuilder(sub)
                                } label: {
                                    Image(systemName: "ellipsis")
                                        .font(.system(size: 11, weight: .medium))
                                        .foregroundStyle(Color.secondary)
                                        .frame(width: 18, height: 18)
                                        .contentShape(Rectangle())
                                }
                                .menuStyle(.borderlessButton)
                                .menuIndicator(.hidden)
                                .fixedSize()
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: 6)
                                .fill(subActive ? Color.primary.opacity(0.09) : (subHovered ? Color.primary.opacity(0.04) : Color.clear))
                        )
                        .help(tooltip(for: sub))
                        .onHover { hovering in
                            hoveredRowId = hovering ? sub.id : (hoveredRowId == sub.id ? nil : hoveredRowId)
                        }
                        .contextMenu {
                            contextMenuBuilder(sub)
                        }
                    }
                }
                .padding(.leading, 24)
                .overlay(alignment: .leading) {
                    Rectangle()
                        .fill(Color.secondary.opacity(0.24))
                        .frame(width: 1)
                        .padding(.leading, 15)
                        .padding(.vertical, 4)
                }
                .padding(.bottom, 4)
            }
        }
    }

    private func formattedSubTitle(_ sub: SessionItem) -> String {
        var base = sub.title
        if let agent = sub.agent, !agent.isEmpty {
            let bracketPrefix = "[\(agent)] "
            if base.hasPrefix(bracketPrefix) {
                base = String(base.dropFirst(bracketPrefix.count))
            }
            return "\(base) (@\(agent))"
        }
        return base
    }

    private func tooltip(for session: SessionItem) -> String {
        var parts = [
            session.title,
            "\(session.messageCount) msg\(session.messageCount == 1 ? "" : "s") • \(relativeDate(session.updatedAt))",
        ]
        if let model = session.shortModelLabel {
            parts.append("Model: \(model)")
        }
        if session.isRunning {
            parts.append("Status: Working")
        }
        return parts.joined(separator: "\n")
    }
}
