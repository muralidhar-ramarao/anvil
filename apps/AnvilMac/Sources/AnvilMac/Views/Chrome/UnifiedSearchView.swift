import Foundation
import SwiftUI

// MARK: - Unified Search Model & Pure Ranking Engine

enum UnifiedSearchSection: String, CaseIterable, Identifiable {
    case sessions = "Sessions"
    case messages = "Messages in Chat"
    case files = "Workspace Files"
    case actions = "Commands & Actions"

    var id: String { rawValue }

    var icon: String {
        switch self {
        case .sessions: return "bubble.left.and.bubble.right"
        case .messages: return "text.magnifyingglass"
        case .files: return "doc.text"
        case .actions: return "command"
        }
    }
}

enum UnifiedSearchPayload: Equatable {
    case switchSession(sessionId: String)
    case jumpToMessage(entryId: String)
    case insertFileReference(relativePath: String)
    case runSlashCommand(command: String)
    case toggleTerminal
    case newSession
    case toggleLeftSidebar
    case openInspector(RightPanelTab)
    case openSettings
    case switchMode(String)
}

struct UnifiedSearchItem: Identifiable, Equatable {
    let id: String
    let section: UnifiedSearchSection
    let title: String
    let subtitle: String
    let icon: String
    let shortcut: String?
    let payload: UnifiedSearchPayload
    let score: Int
}

struct UnifiedSearchMessageInput {
    let id: String
    let senderLabel: String
    let text: String
    let timestamp: Date
}

enum UnifiedSearchEngine {
    static func search(
        query rawQuery: String,
        sessions: [SessionItem],
        messages: [UnifiedSearchMessageInput],
        workspaceFiles: [String],
        slashCommands: [SlashCommandItem],
        activeMode: String
    ) -> [UnifiedSearchItem] {
        let q = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        let builtInActions: [(id: String, title: String, subtitle: String, icon: String, shortcut: String?, payload: UnifiedSearchPayload)] = [
            ("act-terminal", "Toggle Integrated Terminal", "Show or hide bottom split terminal", "terminal", "⌃`", .toggleTerminal),
            ("act-new-session", "New Session", "Start a fresh conversation in active project", "square.and.pencil", "⌘N", .newSession),
            ("act-left-sidebar", "Toggle Projects & Sessions Sidebar", "Collapse or expand left glass segment", "sidebar.leading", "⌘B", .toggleLeftSidebar),
            ("act-files", "Open File Explorer", "Show Files tab in right glass panel", "folder", "⌥⌘1", .openInspector(.files)),
            ("act-mcp", "Open MCP Servers", "Show MCP tab in right glass panel", "puzzlepiece", "⌥⌘2", .openInspector(.mcp)),
            ("act-browser", "Open Embedded Browser", "Show Browser tab in right glass panel", "globe", "⌥⌘3", .openInspector(.browser)),
            ("act-mode", activeMode == "plan" ? "Switch to BUILD Mode" : "Switch to PLAN Mode", "Toggle execution mode", "hammer", nil, .switchMode(activeMode == "plan" ? "build" : "plan")),
            ("act-settings", "Open Settings", "Providers, models, skills, plugins & appearance", "gearshape", "⌘,", .openSettings),
        ]

        if q.isEmpty {
            // Instant Command Palette view when pressing ⌘K with an empty query
            var items: [UnifiedSearchItem] = []
            for act in builtInActions.prefix(5) {
                items.append(UnifiedSearchItem(
                    id: act.id,
                    section: .actions,
                    title: act.title,
                    subtitle: act.subtitle,
                    icon: act.icon,
                    shortcut: act.shortcut,
                    payload: act.payload,
                    score: 100
                ))
            }
            for s in sessions.filter({ !$0.isSubagent }).prefix(5) {
                items.append(UnifiedSearchItem(
                    id: "sess-\(s.id)",
                    section: .sessions,
                    title: s.title,
                    subtitle: "\(s.messageCount) msg\(s.messageCount == 1 ? "" : "s")" + (s.shortModelLabel.map { " • \($0)" } ?? ""),
                    icon: s.isRunning ? "hourglass" : "bubble.left",
                    shortcut: nil,
                    payload: .switchSession(sessionId: s.id),
                    score: 80
                ))
            }
            return items
        }

        var sessionMatches: [UnifiedSearchItem] = []
        for s in sessions {
            let score = matchScore(query: q, primary: s.title, secondary: s.agent ?? s.shortModelLabel ?? "")
            if score > 0 {
                sessionMatches.append(UnifiedSearchItem(
                    id: "sess-\(s.id)",
                    section: .sessions,
                    title: s.title,
                    subtitle: (s.isSubagent ? "Subagent • " : "") + "\(s.messageCount) msg\(s.messageCount == 1 ? "" : "s")",
                    icon: s.isSubagent ? "point.3.connected.trianglepath.dotted" : "bubble.left",
                    shortcut: nil,
                    payload: .switchSession(sessionId: s.id),
                    score: score
                ))
            }
        }
        sessionMatches.sort { $0.score > $1.score }

        var messageMatches: [UnifiedSearchItem] = []
        for m in messages where !m.text.isEmpty {
            let lower = m.text.lowercased()
            if let range = lower.range(of: q) {
                let snippet = extractSnippet(text: m.text, matchRange: range)
                let score = range.lowerBound == lower.startIndex ? 95 : 70
                messageMatches.append(UnifiedSearchItem(
                    id: "msg-\(m.id)",
                    section: .messages,
                    title: snippet,
                    subtitle: "\(m.senderLabel) • \(ChatTimestampFormatter.compact(m.timestamp))",
                    icon: m.senderLabel == "You" ? "person.circle" : "hammer",
                    shortcut: nil,
                    payload: .jumpToMessage(entryId: m.id),
                    score: score
                ))
            }
        }
        messageMatches.sort { $0.score > $1.score }

        var fileMatches: [UnifiedSearchItem] = []
        for rel in workspaceFiles {
            let fileName = (rel as NSString).lastPathComponent
            let score = matchScore(query: q, primary: fileName, secondary: rel)
            if score > 0 {
                fileMatches.append(UnifiedSearchItem(
                    id: "file-\(rel)",
                    section: .files,
                    title: fileName,
                    subtitle: rel,
                    icon: "doc.text",
                    shortcut: "@",
                    payload: .insertFileReference(relativePath: rel),
                    score: score
                ))
            }
        }
        fileMatches.sort { $0.score > $1.score }

        var actionMatches: [UnifiedSearchItem] = []
        for act in builtInActions {
            let score = matchScore(query: q, primary: act.title, secondary: act.subtitle)
            if score > 0 {
                actionMatches.append(UnifiedSearchItem(
                    id: act.id,
                    section: .actions,
                    title: act.title,
                    subtitle: act.subtitle,
                    icon: act.icon,
                    shortcut: act.shortcut,
                    payload: act.payload,
                    score: score
                ))
            }
        }
        for cmd in slashCommands {
            let cmdName = "/\(cmd.name)"
            let score = matchScore(query: q, primary: cmdName, secondary: cmd.description)
            if score > 0 {
                actionMatches.append(UnifiedSearchItem(
                    id: "cmd-\(cmd.name)",
                    section: .actions,
                    title: cmdName,
                    subtitle: cmd.description,
                    icon: "command",
                    shortcut: nil,
                    payload: .runSlashCommand(command: cmdName),
                    score: score
                ))
            }
        }
        actionMatches.sort { $0.score > $1.score }

        var combined: [UnifiedSearchItem] = []
        combined.append(contentsOf: sessionMatches.prefix(5))
        combined.append(contentsOf: messageMatches.prefix(5))
        combined.append(contentsOf: fileMatches.prefix(6))
        combined.append(contentsOf: actionMatches.prefix(6))
        return combined
    }

    private static func matchScore(query: String, primary: String, secondary: String) -> Int {
        let p = primary.lowercased()
        let s = secondary.lowercased()
        if p == query { return 120 }
        if p.hasPrefix(query) { return 100 }
        if p.contains(" \(query)") || p.contains("/\(query)") || p.contains("-\(query)") || p.contains("_\(query)") {
            return 88
        }
        if p.contains(query) { return 75 }
        if s.hasPrefix(query) { return 60 }
        if s.contains(query) { return 45 }
        return 0
    }

    private static func extractSnippet(text: String, matchRange: Range<String.Index>) -> String {
        let clean = text.replacingOccurrences(of: "\n", with: " ")
        let lower = clean.lowercased()
        guard let r = lower.range(of: String(text[matchRange]).lowercased()) else {
            return String(clean.prefix(90))
        }
        let startOffset = max(0, lower.distance(from: lower.startIndex, to: r.lowerBound) - 24)
        let startIdx = clean.index(clean.startIndex, offsetBy: startOffset, limitedBy: clean.endIndex) ?? clean.startIndex
        let endIdx = clean.index(startIdx, offsetBy: 92, limitedBy: clean.endIndex) ?? clean.endIndex
        let prefix = startOffset > 0 ? "…" : ""
        let suffix = endIdx < clean.endIndex ? "…" : ""
        return prefix + String(clean[startIdx..<endIdx]).trimmingCharacters(in: .whitespaces) + suffix
    }
}

// MARK: - Lightweight Cached Workspace File Indexer

@MainActor
final class WorkspaceFileIndex: ObservableObject {
    @Published private(set) var files: [String] = []
    private var indexedRoot: String = ""
    private var scanTask: Task<Void, Never>? = nil

    nonisolated private static let ignoredDirs: Set<String> = [
        ".git", "node_modules", "dist", "build", ".build", ".swiftpm", "target",
        ".next", ".nuxt", ".cache", "__pycache__", ".venv", "venv", "DerivedData",
    ]

    func ensureIndexed(rootPath: String) {
        guard !rootPath.isEmpty, rootPath != indexedRoot else { return }
        indexedRoot = rootPath
        scanTask?.cancel()
        scanTask = Task.detached(priority: .utility) {
            let collected = Self.scanWorkspace(rootPath: rootPath, maxFiles: 1500)
            await MainActor.run { [weak self] in
                guard let self, self.indexedRoot == rootPath else { return }
                self.files = collected
            }
        }
    }

    nonisolated private static func scanWorkspace(rootPath: String, maxFiles: Int) -> [String] {
        let fm = FileManager.default
        let rootURL = URL(fileURLWithPath: rootPath).standardizedFileURL
        let rootPrefix = rootURL.path.hasSuffix("/") ? rootURL.path : rootURL.path + "/"
        guard let enumerator = fm.enumerator(
            at: rootURL,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else {
            return []
        }

        var out: [String] = []
        out.reserveCapacity(256)
        while let url = enumerator.nextObject() as? URL {
            if Task.isCancelled || out.count >= maxFiles { break }
            let name = url.lastPathComponent
            if let values = try? url.resourceValues(forKeys: [.isDirectoryKey]), values.isDirectory == true {
                if ignoredDirs.contains(name) {
                    enumerator.skipDescendants()
                }
                continue
            }
            let full = url.standardizedFileURL.path
            if full.hasPrefix(rootPrefix) {
                out.append(String(full.dropFirst(rootPrefix.count)))
            }
        }
        return out
    }
}

// MARK: - Floating Liquid Glass Unified Search Results Popover

struct UnifiedSearchPopoverView: View {
    let results: [UnifiedSearchItem]
    @Binding var selectedIndex: Int
    let query: String
    let onSelect: (UnifiedSearchItem) -> Void
    let onDismiss: () -> Void

    private var groupedSections: [(section: UnifiedSearchSection, items: [(globalIdx: Int, item: UnifiedSearchItem)])] {
        var buckets: [UnifiedSearchSection: [(Int, UnifiedSearchItem)]] = [:]
        for (idx, item) in results.enumerated() {
            buckets[item.section, default: []].append((idx, item))
        }
        return UnifiedSearchSection.allCases.compactMap { sec in
            guard let list = buckets[sec], !list.isEmpty else { return nil }
            return (sec, list)
        }
    }

    var body: some View {
        AnvilGlassSegment(cornerRadius: 14, elevated: true) {
            VStack(alignment: .leading, spacing: 0) {
                if results.isEmpty {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass")
                            .foregroundStyle(Color.secondary)
                        Text("No matches for \"\(query)\"")
                            .font(AnvilFont.bodyUI)
                            .foregroundStyle(Color.secondary)
                        Spacer()
                    }
                    .padding(14)
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(groupedSections, id: \.section) { group in
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 5) {
                                        Image(systemName: group.section.icon)
                                            .font(.system(size: 10, weight: .semibold))
                                        Text(group.section.rawValue.uppercased())
                                            .font(AnvilFont.sectionHeader)
                                    }
                                    .foregroundStyle(Color.secondary)
                                    .padding(.horizontal, 10)
                                    .padding(.top, 4)
                                    .padding(.bottom, 2)

                                    ForEach(group.items, id: \.item.id) { entry in
                                        let isSelected = entry.globalIdx == selectedIndex
                                        Button {
                                            onSelect(entry.item)
                                        } label: {
                                            HStack(spacing: 9) {
                                                Image(systemName: entry.item.icon)
                                                    .font(.system(size: 12, weight: .medium))
                                                    .foregroundStyle(isSelected ? Color.accentColor : Color.secondary)
                                                    .frame(width: 18)

                                                VStack(alignment: .leading, spacing: 1) {
                                                    Text(entry.item.title)
                                                        .font(AnvilFont.bodyUIMedium)
                                                        .foregroundStyle(Color(nsColor: .labelColor))
                                                        .lineLimit(1)
                                                        .truncationMode(.tail)
                                                    if !entry.item.subtitle.isEmpty {
                                                        Text(entry.item.subtitle)
                                                            .font(AnvilFont.captionUI)
                                                            .foregroundStyle(Color.secondary)
                                                            .lineLimit(1)
                                                            .truncationMode(.middle)
                                                    }
                                                }

                                                Spacer(minLength: 6)

                                                if let shortcut = entry.item.shortcut {
                                                    Text(shortcut)
                                                        .font(AnvilFont.badge)
                                                        .foregroundStyle(Color.secondary)
                                                        .padding(.horizontal, 5)
                                                        .padding(.vertical, 2)
                                                        .background(Color.primary.opacity(0.06))
                                                        .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                                                }
                                            }
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 6)
                                            .background(
                                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                                    .fill(isSelected ? Color.accentColor.opacity(0.15) : Color.clear)
                                            )
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .onHover { hovering in
                                            if hovering {
                                                selectedIndex = entry.globalIdx
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        .padding(8)
                    }
                    .frame(maxHeight: 360)
                }

                Divider().opacity(0.45)

                HStack(spacing: 12) {
                    Text("↑↓ Navigate")
                    Text("↩ Open")
                    Text("Esc Dismiss")
                    Spacer()
                }
                .font(AnvilFont.captionUI)
                .foregroundStyle(Color.secondary.opacity(0.8))
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
            }
        }
        .frame(width: 480)
        .fixedSize(horizontal: false, vertical: true)
    }
}
