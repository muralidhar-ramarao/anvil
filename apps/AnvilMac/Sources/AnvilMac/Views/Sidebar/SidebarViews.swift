import AppKit
import SwiftUI

// MARK: - Unified Left Liquid Glass Segment (Projects | Sessions)

struct GlassLeftSegmentView: View {
    @ObservedObject var client: AnvilClient
    @Binding var searchQuery: String
    @Binding var projectsSubWidth: CGFloat
    let totalWidth: CGFloat
    let onOpenSettings: () -> Void

    @State private var dragStartSubWidth: CGFloat? = nil
    @State private var dividerHovered: Bool = false

    var body: some View {
        let clampedProjectsWidth = AnvilLayoutMetrics.clampProjectsSubWidth(
            projectsSubWidth,
            totalLeftWidth: totalWidth
        )

        AnvilGlassSegment {
            HStack(spacing: 0) {
                ProjectsSidebarView(
                    client: client,
                    onOpenSettings: onOpenSettings
                )
                .frame(width: clampedProjectsWidth)

                // Hairline internal vertical split between Projects and Sessions
                ZStack {
                    Rectangle()
                        .fill(Color.primary.opacity(dividerHovered ? 0.18 : 0.08))
                        .frame(width: 1)
                }
                .frame(width: 7)
                .contentShape(Rectangle())
                .onHover { hovering in
                    dividerHovered = hovering
                    if hovering {
                        NSCursor.resizeLeftRight.push()
                    } else if dragStartSubWidth == nil {
                        NSCursor.pop()
                    }
                }
                .gesture(
                    DragGesture(minimumDistance: 1, coordinateSpace: .global)
                        .onChanged { value in
                            if dragStartSubWidth == nil {
                                dragStartSubWidth = clampedProjectsWidth
                            }
                            let proposed = (dragStartSubWidth ?? clampedProjectsWidth) + value.translation.width
                            projectsSubWidth = AnvilLayoutMetrics.clampProjectsSubWidth(
                                proposed,
                                totalLeftWidth: totalWidth
                            )
                        }
                        .onEnded { _ in
                            dragStartSubWidth = nil
                            if !dividerHovered {
                                NSCursor.pop()
                            }
                        }
                )
                .onTapGesture(count: 2) {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        projectsSubWidth = AnvilLayoutMetrics.defaultProjectsSubWidth
                    }
                }

                SessionsColumnView(
                    client: client,
                    searchQuery: $searchQuery
                )
                .frame(maxWidth: .infinity)
            }
        }
    }
}

// MARK: - Left Sub-Column: Opened Projects + Bottom Settings

struct ProjectsSidebarView: View {
    @ObservedObject var client: AnvilClient
    let onOpenSettings: () -> Void

    @State private var hoveredProjectPath: String? = nil
    @State private var settingsHovered: Bool = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Text("Projects")
                    .font(AnvilFont.panelTitle)
                    .foregroundStyle(Color(nsColor: .labelColor))
                Spacer()
                Button {
                    client.addProjectFolder()
                } label: {
                    Image(systemName: "folder.badge.plus")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(Color.secondary)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Add Project Folder (⇧⌘O)")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 9)

            Divider().opacity(0.45)

            ScrollView {
                LazyVStack(spacing: 3) {
                    ForEach(client.projects) { project in
                        let isSelected = project.path == client.workspacePath
                        let isHovered = hoveredProjectPath == project.path
                        Button {
                            client.selectProject(project)
                        } label: {
                            HStack(alignment: .top, spacing: 7) {
                                Image(systemName: isSelected ? "folder.fill" : "folder")
                                    .font(.system(size: 12))
                                    .foregroundStyle(isSelected ? Color.accentColor : Color.secondary)
                                    .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 4) {
                                        Text(project.name)
                                            .font(AnvilFont.bodyUI)
                                            .fontWeight(isSelected ? .semibold : .regular)
                                            .foregroundStyle(isSelected ? Color(nsColor: .labelColor) : Color.secondary)
                                            .lineLimit(1)
                                        Spacer(minLength: 2)
                                        if isSelected {
                                            Circle()
                                                .fill(client.isConnected ? Color.green : Color.orange)
                                                .frame(width: 6, height: 6)
                                        }
                                    }

                                    if isSelected, let branch = client.gitBranch {
                                        Label(branch, systemImage: "arrow.triangle.branch")
                                            .font(AnvilFont.captionUI)
                                            .foregroundStyle(Color.purple.opacity(0.9))
                                            .lineLimit(1)
                                    } else {
                                        Text(project.displayPath)
                                            .font(AnvilFont.captionUI)
                                            .foregroundStyle(Color.secondary.opacity(0.8))
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                    }
                                }
                            }
                            .padding(.vertical, 6)
                            .padding(.horizontal, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(
                                        isSelected
                                            ? Color.accentColor.opacity(0.15)
                                            : (isHovered ? Color.primary.opacity(0.05) : Color.clear)
                                    )
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .onHover { hovering in
                            hoveredProjectPath = hovering ? project.path : (hoveredProjectPath == project.path ? nil : hoveredProjectPath)
                        }
                        .help(project.displayPath)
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
                .padding(.horizontal, 6)
                .padding(.vertical, 6)
            }

            Divider().opacity(0.45)

            // Bottom pinned Settings button in the leftmost glass column
            Button {
                onOpenSettings()
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "gearshape")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(settingsHovered ? Color(nsColor: .labelColor) : Color.secondary)
                    Text("Settings")
                        .font(AnvilFont.secondaryUIMedium)
                        .foregroundStyle(settingsHovered ? Color(nsColor: .labelColor) : Color.secondary)
                    Spacer()
                    Text("⌘,")
                        .font(AnvilFont.badge)
                        .foregroundStyle(Color.secondary.opacity(0.7))
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(settingsHovered ? Color.primary.opacity(0.07) : Color.clear)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(6)
            .onHover { hovering in settingsHovered = hovering }
            .help("Open Anvil Settings (⌘,)")
        }
    }
}

// MARK: - Right Sub-Column (inside Glass Left): Per-Project Sessions Tree

struct SessionsColumnView: View {
    @ObservedObject var client: AnvilClient
    @Binding var searchQuery: String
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
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                    Text("Sessions")
                        .font(AnvilFont.panelTitle)
                        .foregroundStyle(Color(nsColor: .labelColor))
                        .lineLimit(1)
                    HStack(spacing: 5) {
                        Text("\(totalTopLevelCount) in \(activeProjectName)")
                            .font(AnvilFont.captionUI)
                            .foregroundStyle(Color.secondary)
                            .lineLimit(1)
                        if !effectiveRunningIds.isEmpty {
                            HStack(spacing: 3) {
                                WorkingHourglassView(size: 11)
                                Text("\(effectiveRunningIds.count)")
                                    .font(AnvilFont.tabularSmall)
                                    .foregroundStyle(Color.accentColor)
                            }
                        }
                    }
                }
                Spacer(minLength: 4)
                Button {
                    client.switchSession(nil)
                } label: {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(client.isConnected && !client.isBusy ? Color.accentColor : Color.secondary.opacity(0.45))
                        .frame(width: 26, height: 26)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(Color.accentColor.opacity(client.isConnected && !client.isBusy ? 0.13 : 0.04))
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!client.isConnected || client.isBusy)
                .help("New Session in \(activeProjectName) (⌘N)")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)

            Divider().opacity(0.45)

            if nodes.isEmpty {
                VStack(spacing: 10) {
                    Spacer()
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 26))
                        .foregroundStyle(Color.secondary.opacity(0.5))
                    Text(client.sessions.isEmpty ? "No sessions yet" : "No matching sessions")
                        .font(AnvilFont.bodyUI)
                        .foregroundStyle(Color.secondary)
                    if client.sessions.isEmpty {
                        Button {
                            client.switchSession(nil)
                        } label: {
                            Label("New Session", systemImage: "plus.bubble")
                                .font(AnvilFont.secondaryUIMedium)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(!client.isConnected)
                    }
                    Spacer()
                }
                .padding()
                .frame(maxWidth: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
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
                        }
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 6)
                }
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
                    WorkingHourglassView(size: 13)
                        .help("Session is actively working")
                }

                Button {
                    if client.isConnected && !isActive {
                        client.switchSession(session.id)
                    }
                } label: {
                    Text(session.title)
                        .font(AnvilFont.bodyUI)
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
                                WorkingHourglassView(size: 12)
                                    .help("Subagent is actively working")
                            }

                            Button {
                                if client.isConnected && !subActive {
                                    client.switchSession(sub.id)
                                }
                            } label: {
                                Text(subTitle)
                                    .font(AnvilFont.secondaryUI)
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
