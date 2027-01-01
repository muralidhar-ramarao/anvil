import AppKit
import SwiftUI

struct WorkspaceFileNode: Identifiable, Hashable {
    var id: String { path }
    let name: String
    let path: String
    let relativePath: String
    let isDirectory: Bool
    let sizeBytes: Int64
}

struct RightInspectorView: View {
    @ObservedObject var client: AnvilClient
    var showTabBar: Bool = true
    let onOpenSettings: (SettingsTab) -> Void
    @State private var hoveredTab: RightPanelTab? = nil

    var body: some View {
        VStack(spacing: 0) {
            if showTabBar {
                // Top icon-only tab header + collapse button
                HStack(spacing: 8) {
                    HStack(spacing: 2) {
                        ForEach(RightPanelTab.allCases) { tab in
                            let isSelected = client.rightPanelTab == tab
                            let isHovered = hoveredTab == tab
                            Button {
                                withAnimation(.easeInOut(duration: 0.14)) {
                                    client.rightPanelTab = tab
                                }
                            } label: {
                                Image(systemName: tab.icon)
                                    .font(.system(size: 13, weight: isSelected ? .semibold : .regular))
                                    .foregroundStyle(isSelected ? Color(nsColor: .labelColor) : Color.secondary)
                                    .frame(maxWidth: .infinity)
                                    .frame(height: 24)
                                    .background(
                                        RoundedRectangle(cornerRadius: 6)
                                            .fill(
                                                isSelected
                                                    ? Color(nsColor: .controlBackgroundColor)
                                                    : (isHovered ? Color.primary.opacity(0.05) : Color.clear)
                                            )
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 6)
                                            .stroke(isSelected ? Color.secondary.opacity(0.22) : Color.clear, lineWidth: 0.5)
                                    )
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(tab.label)
                            .help("\(tab.label) (\(tab.shortcutHint))")
                            .onHover { hovering in
                                hoveredTab = hovering ? tab : (hoveredTab == tab ? nil : hoveredTab)
                            }
                        }
                    }
                    .padding(2)
                    .background(Color.primary.opacity(0.06))
                    .clipShape(RoundedRectangle(cornerRadius: 8))

                    Button {
                        withAnimation(.easeInOut(duration: 0.16)) {
                            client.rightPanelVisible = false
                        }
                    } label: {
                        Image(systemName: "sidebar.trailing")
                            .font(.callout)
                    }
                    .buttonStyle(.borderless)
                    .help("Hide Right Panel (⌥⌘I)")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
            } else {
                // Compact Liquid Glass header when Files/MCP/Browser tabs live in the top-right window bar
                HStack(spacing: 7) {
                    Image(systemName: client.rightPanelTab.icon)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(Color.accentColor)
                    Text(client.rightPanelTab.label)
                        .font(AnvilFont.panelTitle)
                        .foregroundStyle(Color(nsColor: .labelColor))
                    Spacer()
                    Button {
                        withAnimation(.spring(response: 0.26, dampingFraction: 0.86)) {
                            client.rightPanelVisible = false
                        }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Color.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Hide Right Panel (⌥⌘I)")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
            }

            Divider().opacity(0.45)

            switch client.rightPanelTab {
            case .files:
                RightFilesTabView(client: client)
            case .mcp:
                RightMcpTabView(client: client, onOpenSettings: {
                    onOpenSettings(.mcp)
                })
            case .browser:
                EmbeddedBrowserView(client: client, browser: client.browserController)
            }
        }
        .background(Color.clear)
    }
}

// MARK: - Tab 1: Workspace File Explorer

private struct RightFilesTabView: View {
    @ObservedObject var client: AnvilClient
    @State private var searchQuery: String = ""
    @State private var searchResults: [WorkspaceFileNode] = []
    @State private var isSearching: Bool = false
    @State private var searchTask: Task<Void, Never>? = nil
    @State private var reloadTask: Task<Void, Never>? = nil
    @State private var showHidden: Bool = false
    @State private var expandedDirs: Set<String> = []
    @State private var directoryCache: [String: [WorkspaceFileNode]] = [:]
    @State private var previewFile: WorkspaceFileNode? = nil
    @State private var previewContent: String = ""

    private nonisolated static let ignoredDirs: Set<String> = [
        ".git", "node_modules", ".build", "target", ".next", ".turbo", "__pycache__", ".venv", "dist",
    ]

    private var rootNodes: [WorkspaceFileNode] {
        directoryCache[client.workspacePath] ?? []
    }

    var body: some View {
        VStack(spacing: 0) {
            // Search & toolbar
            VStack(spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: "folder.fill")
                        .font(.caption)
                        .foregroundStyle(Color.accentColor)
                    Text(URL(fileURLWithPath: client.workspacePath).lastPathComponent)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                    Spacer()
                    Button {
                        showHidden.toggle()
                        reloadAll()
                    } label: {
                        Image(systemName: showHidden ? "eye.fill" : "eye.slash")
                            .font(.caption)
                            .foregroundStyle(showHidden ? Color.accentColor : Color.secondary)
                    }
                    .buttonStyle(.borderless)
                    .help(showHidden ? "Hide dotfiles & build folders" : "Show hidden files & build folders")

                    Button {
                        reloadAll()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.caption)
                    }
                    .buttonStyle(.borderless)
                    .help("Refresh file explorer")
                }

                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.caption2)
                        .foregroundStyle(Color.secondary)
                    TextField("Filter files…", text: $searchQuery)
                        .textFieldStyle(.plain)
                        .font(.caption)
                    if !searchQuery.isEmpty {
                        Button {
                            searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.caption2)
                                .foregroundStyle(Color.secondary)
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
            .padding(10)

            Divider()

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 1) {
                    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        if isSearching && searchResults.isEmpty {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.mini)
                                Text("Searching…")
                                    .font(.caption)
                                    .foregroundStyle(Color.secondary)
                            }
                            .padding(14)
                        } else if searchResults.isEmpty {
                            Text("No files matching \"\(searchQuery)\"")
                                .font(.caption)
                                .foregroundStyle(Color.secondary)
                                .padding(14)
                        } else {
                            ForEach(searchResults) { node in
                                fileRow(node, depth: 0, showRelPath: true)
                            }
                        }
                    } else if rootNodes.isEmpty {
                        Text("Workspace folder is empty")
                            .font(.caption)
                            .foregroundStyle(Color.secondary)
                            .padding(14)
                    } else {
                        ForEach(flattenedTree(from: client.workspacePath, depth: 0), id: \.node.id) { item in
                            fileRow(item.node, depth: item.depth, showRelPath: false)
                        }
                    }
                }
                .padding(.vertical, 6)
                .padding(.horizontal, 6)
            }
        }
        .onAppear {
            reloadAll()
        }
        .onDisappear {
            searchTask?.cancel()
            reloadTask?.cancel()
        }
        .onChange(of: client.workspacePath) { _, _ in
            expandedDirs.removeAll()
            reloadAll()
            scheduleSearch(for: searchQuery)
        }
        .onChange(of: client.workspaceFilesVersion) { _, _ in
            reloadAll()
            if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                scheduleSearch(for: searchQuery)
            }
        }
        .onChange(of: searchQuery) { _, newValue in
            scheduleSearch(for: newValue)
        }
        .sheet(item: $previewFile) { node in
            FilePreviewSheet(
                node: node,
                content: previewContent,
                onAttach: {
                    client.addAttachment(from: URL(fileURLWithPath: node.path))
                    previewFile = nil
                },
                onInsertMention: {
                    client.insertIntoComposer("@\(node.relativePath)")
                    previewFile = nil
                }
            )
        }
    }

    private struct FlattenedEntry {
        let node: WorkspaceFileNode
        let depth: Int
    }

    private func flattenedTree(from dirPath: String, depth: Int) -> [FlattenedEntry] {
        guard depth < 8 else { return [] }
        let children = directoryCache[dirPath] ?? []
        var result: [FlattenedEntry] = []
        for child in children {
            result.append(FlattenedEntry(node: child, depth: depth))
            if child.isDirectory && expandedDirs.contains(child.path) {
                result.append(contentsOf: flattenedTree(from: child.path, depth: depth + 1))
            }
        }
        return result
    }

    @ViewBuilder
    private func fileRow(_ node: WorkspaceFileNode, depth: Int, showRelPath: Bool) -> some View {
        let isExpanded = expandedDirs.contains(node.path)
        HStack(spacing: 5) {
            if node.isDirectory {
                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(Color.secondary)
                    .frame(width: 11)
            } else {
                Spacer().frame(width: 11)
            }

            Image(systemName: iconName(for: node, expanded: isExpanded))
                .font(.caption)
                .foregroundStyle(iconColor(for: node))
                .frame(width: 14)

            VStack(alignment: .leading, spacing: 1) {
                Text(node.name)
                    .font(.caption)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if showRelPath && node.relativePath != node.name {
                    Text(node.relativePath)
                        .font(.system(size: 10))
                        .foregroundStyle(Color.secondary)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
            }

            Spacer(minLength: 4)

            if !node.isDirectory {
                Button {
                    client.insertIntoComposer("@\(node.relativePath)")
                } label: {
                    Image(systemName: "at")
                        .font(.system(size: 10))
                        .foregroundStyle(Color.secondary)
                }
                .buttonStyle(.plain)
                .help("Insert @\(node.relativePath) into prompt")

                Button {
                    client.addAttachment(from: URL(fileURLWithPath: node.path))
                } label: {
                    Image(systemName: "paperclip")
                        .font(.system(size: 10))
                        .foregroundStyle(Color.secondary)
                }
                .buttonStyle(.plain)
                .help("Attach file to prompt")
            }
        }
        .padding(.leading, CGFloat(depth) * 14 + 4)
        .padding(.trailing, 6)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture {
            if node.isDirectory {
                toggleDir(node.path)
            } else {
                openPreview(node)
            }
        }
        .contextMenu {
            if !node.isDirectory {
                Button("Preview File") { openPreview(node) }
                Button("Insert @\(node.relativePath)") {
                    client.insertIntoComposer("@\(node.relativePath)")
                }
                Button("Attach to Prompt") {
                    client.addAttachment(from: URL(fileURLWithPath: node.path))
                }
                Divider()
            }
            Button("Copy Relative Path") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(node.relativePath, forType: .string)
            }
            Button("Open in Default App") {
                NSWorkspace.shared.open(URL(fileURLWithPath: node.path))
            }
            Button("Reveal in Finder") {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: node.path)])
            }
        }
    }

    private func toggleDir(_ path: String) {
        if expandedDirs.contains(path) {
            expandedDirs.remove(path)
        } else {
            expandedDirs.insert(path)
            let root = client.workspacePath
            let includeHidden = showHidden
            Task.detached(priority: .userInitiated) {
                let loaded = Self.scanDirectory(path, workspaceRoot: root, showHidden: includeHidden)
                await MainActor.run {
                    directoryCache[path] = loaded
                }
            }
        }
    }

    private func reloadAll() {
        reloadTask?.cancel()
        let root = client.workspacePath
        let expanded = Array(expandedDirs)
        let includeHidden = showHidden
        reloadTask = Task.detached(priority: .userInitiated) {
            var next: [String: [WorkspaceFileNode]] = [:]
            next[root] = Self.scanDirectory(root, workspaceRoot: root, showHidden: includeHidden)
            for dir in expanded {
                if Task.isCancelled { return }
                if FileManager.default.fileExists(atPath: dir) {
                    next[dir] = Self.scanDirectory(dir, workspaceRoot: root, showHidden: includeHidden)
                }
            }
            if Task.isCancelled { return }
            let snapshot = next
            await MainActor.run {
                directoryCache = snapshot
            }
        }
    }

    private func scheduleSearch(for rawQuery: String) {
        searchTask?.cancel()
        let trimmed = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else {
            searchResults = []
            isSearching = false
            return
        }
        let root = client.workspacePath
        let includeHidden = showHidden
        isSearching = true
        searchTask = Task.detached(priority: .userInitiated) {
            try? await Task.sleep(nanoseconds: 140_000_000)
            if Task.isCancelled { return }
            let matches = Self.scanMatchingFiles(
                query: trimmed,
                workspaceRoot: root,
                showHidden: includeHidden,
                limit: 120
            )
            if Task.isCancelled { return }
            await MainActor.run {
                searchResults = matches
                isSearching = false
            }
        }
    }

    nonisolated private static func scanDirectory(
        _ dirPath: String,
        workspaceRoot: String,
        showHidden: Bool
    ) -> [WorkspaceFileNode] {
        let fm = FileManager.default
        let rootURL = URL(fileURLWithPath: workspaceRoot).standardizedFileURL
        let dirURL = URL(fileURLWithPath: dirPath).standardizedFileURL
        guard let urls = try? fm.contentsOfDirectory(
            at: dirURL,
            includingPropertiesForKeys: [.isDirectoryKey, .fileSizeKey, .isSymbolicLinkKey],
            options: []
        ) else {
            return []
        }

        var nodes: [WorkspaceFileNode] = []
        for url in urls {
            let name = url.lastPathComponent
            if !showHidden {
                if name == ".DS_Store" { continue }
                if name.hasPrefix(".") && name != ".anvil" && name != ".mcp.json" { continue }
                if ignoredDirs.contains(name) { continue }
            }
            let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey])
            let isDir = values?.isDirectory ?? false
            let size = Int64(values?.fileSize ?? 0)
            let fullPath = url.standardizedFileURL.path
            let rel: String
            if fullPath.hasPrefix(rootURL.path + "/") {
                rel = String(fullPath.dropFirst(rootURL.path.count + 1))
            } else {
                rel = name
            }
            nodes.append(WorkspaceFileNode(
                name: name,
                path: fullPath,
                relativePath: rel,
                isDirectory: isDir,
                sizeBytes: size
            ))
        }

        return nodes.sorted { a, b in
            if a.isDirectory != b.isDirectory { return a.isDirectory && !b.isDirectory }
            return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }
    }

    nonisolated private static func scanMatchingFiles(
        query: String,
        workspaceRoot: String,
        showHidden: Bool,
        limit: Int
    ) -> [WorkspaceFileNode] {
        let fm = FileManager.default
        let rootURL = URL(fileURLWithPath: workspaceRoot).standardizedFileURL
        guard let enumerator = fm.enumerator(
            at: rootURL,
            includingPropertiesForKeys: [.isDirectoryKey, .fileSizeKey],
            options: [.skipsPackageDescendants]
        ) else {
            return []
        }
        var results: [WorkspaceFileNode] = []
        while let url = enumerator.nextObject() as? URL {
            if Task.isCancelled { return [] }
            let name = url.lastPathComponent
            let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey])
            let isDir = values?.isDirectory ?? false
            if !showHidden {
                if name == ".DS_Store" { continue }
                if isDir && (ignoredDirs.contains(name) || (name.hasPrefix(".") && name != ".anvil")) {
                    enumerator.skipDescendants()
                    continue
                }
                if !isDir && name.hasPrefix(".") && name != ".mcp.json" {
                    continue
                }
            }
            if isDir { continue }
            let fullPath = url.standardizedFileURL.path
            let rel = fullPath.hasPrefix(rootURL.path + "/")
                ? String(fullPath.dropFirst(rootURL.path.count + 1))
                : name
            if rel.lowercased().contains(query) {
                results.append(WorkspaceFileNode(
                    name: name,
                    path: fullPath,
                    relativePath: rel,
                    isDirectory: false,
                    sizeBytes: Int64(values?.fileSize ?? 0)
                ))
                if results.count >= limit { break }
            }
        }
        return results
    }

    private func openPreview(_ node: WorkspaceFileNode) {
        let url = URL(fileURLWithPath: node.path)
        if node.sizeBytes > 512 * 1024 {
            previewContent = "// File is \(node.sizeBytes / 1024) KB — showing first 128 KB.\n\n"
            if let handle = try? FileHandle(forReadingFrom: url) {
                let data = handle.readData(ofLength: 128 * 1024)
                try? handle.close()
                previewContent += String(data: data, encoding: .utf8) ?? "[Binary file — cannot display as text]"
            }
        } else if let data = try? Data(contentsOf: url) {
            if data.prefix(2048).contains(0) {
                previewContent = "[Binary file — \(node.sizeBytes) bytes]"
            } else {
                previewContent = String(data: data, encoding: .utf8) ?? "[Unable to decode UTF-8]"
            }
        } else {
            previewContent = "[Unable to read file]"
        }
        previewFile = node
    }

    private func iconName(for node: WorkspaceFileNode, expanded: Bool) -> String {
        if node.isDirectory { return expanded ? "folder.fill" : "folder" }
        switch URL(fileURLWithPath: node.name).pathExtension.lowercased() {
        case "swift": return "swift"
        case "ts", "tsx", "js", "jsx", "mjs": return "chevron.left.forwardslash.chevron.right"
        case "rs": return "gearshape.2"
        case "json", "jsonc", "yaml", "yml", "toml": return "curlybraces"
        case "md", "txt": return "doc.text"
        case "png", "jpg", "jpeg", "gif", "webp", "svg": return "photo"
        case "sh", "zsh", "bash": return "terminal"
        default: return "doc"
        }
    }

    private func iconColor(for node: WorkspaceFileNode) -> Color {
        if node.isDirectory { return Color.accentColor }
        switch URL(fileURLWithPath: node.name).pathExtension.lowercased() {
        case "swift": return Color.orange
        case "ts", "tsx": return Color.blue
        case "js", "jsx", "mjs": return Color.yellow
        case "rs": return Color.red
        case "json", "jsonc", "yaml", "yml": return Color.green
        case "md": return Color.purple
        default: return Color.secondary
        }
    }
}

private struct FilePreviewSheet: View {
    let node: WorkspaceFileNode
    let content: String
    let onAttach: () -> Void
    let onInsertMention: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "doc.text")
                    .foregroundStyle(Color.accentColor)
                VStack(alignment: .leading, spacing: 1) {
                    Text(node.name)
                        .font(.headline)
                    Text(node.relativePath)
                        .font(.caption2)
                        .foregroundStyle(Color.secondary)
                }
                Spacer()
                Button {
                    onInsertMention()
                } label: {
                    Label("Insert @", systemImage: "at")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Button {
                    onAttach()
                } label: {
                    Label("Attach", systemImage: "paperclip")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)

                Button("Close") { dismiss() }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
            .padding(14)

            Divider()

            ScrollView([.vertical, .horizontal]) {
                Text(content)
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(14)
            }
            .background(Color(nsColor: .textBackgroundColor))
        }
        .frame(width: 720, height: 520)
    }
}

// MARK: - Tab 2: Right Panel MCP Inspector

private struct RightMcpTabView: View {
    @ObservedObject var client: AnvilClient
    let onOpenSettings: () -> Void
    @State private var searchQuery: String = ""
    @State private var expandedServers: Set<String> = []

    private var filteredServers: [McpServerSummary] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return client.mcpServers }
        return client.mcpServers.filter { s in
            s.name.lowercased().contains(q) || s.tools.contains(where: { $0.name.lowercased().contains(q) })
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 8) {
                HStack {
                    let connected = client.mcpServers.filter { $0.status == "connected" }.count
                    Text("\(connected)/\(client.mcpServers.count) connected")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Color.secondary)
                    Spacer()
                    Button {
                        client.reloadMcp()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.caption)
                    }
                    .buttonStyle(.borderless)
                    .help("Reload MCP servers")
                    .disabled(!client.isConnected)

                    Button {
                        onOpenSettings()
                    } label: {
                        Label("Manage", systemImage: "plus")
                            .font(.caption)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                }

                if !client.mcpServers.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "magnifyingglass")
                            .font(.caption2)
                            .foregroundStyle(Color.secondary)
                        TextField("Filter servers or tools…", text: $searchQuery)
                            .textFieldStyle(.plain)
                            .font(.caption)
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

            if filteredServers.isEmpty {
                VStack(spacing: 10) {
                    Spacer()
                    Image(systemName: "puzzlepiece")
                        .font(.system(size: 28))
                        .foregroundStyle(Color.secondary.opacity(0.6))
                    Text(client.mcpServers.isEmpty ? "No MCP servers configured" : "No matching servers")
                        .font(.callout)
                        .foregroundStyle(Color.secondary)
                    Button {
                        onOpenSettings()
                    } label: {
                        Label("Add MCP Server in Settings…", systemImage: "plus.circle")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    Spacer()
                }
                .padding()
                .frame(maxWidth: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(filteredServers) { srv in
                            mcpCard(srv)
                        }
                    }
                    .padding(10)
                }
            }
        }
    }

    @ViewBuilder
    private func mcpCard(_ srv: McpServerSummary) -> some View {
        let isExpanded = expandedServers.contains(srv.name)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusColor(srv.status))
                    .frame(width: 7, height: 7)
                Text(srv.name)
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                Text(srv.source)
                    .font(.system(size: 9))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Color.secondary.opacity(0.14))
                    .clipShape(Capsule())
                Spacer()
                Toggle("", isOn: Binding(
                    get: { srv.enabled },
                    set: { client.setMcpServerEnabled(srv.name, enabled: $0) }
                ))
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.mini)
            }

            if let err = srv.error, !err.isEmpty {
                Text(err)
                    .font(.caption2)
                    .foregroundStyle(Color.red)
                    .lineLimit(3)
            }

            if !srv.tools.isEmpty {
                Button {
                    if isExpanded {
                        expandedServers.remove(srv.name)
                    } else {
                        expandedServers.insert(srv.name)
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9))
                        let enabledCount = srv.tools.filter { $0.enabled }.count
                        Text("\(enabledCount)/\(srv.tools.count) tools enabled")
                            .font(.caption2)
                    }
                    .foregroundStyle(Color.secondary)
                }
                .buttonStyle(.plain)

                if isExpanded {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(srv.tools) { tool in
                            HStack(spacing: 6) {
                                Toggle("", isOn: Binding(
                                    get: { tool.enabled },
                                    set: { client.setMcpToolEnabled(server: srv.name, tool: tool.name, enabled: $0) }
                                ))
                                .labelsHidden()
                                .toggleStyle(.checkbox)
                                .controlSize(.mini)

                                VStack(alignment: .leading, spacing: 1) {
                                    Text(tool.name)
                                        .font(.caption2.monospaced())
                                        .lineLimit(1)
                                    if !tool.description.isEmpty {
                                        Text(tool.description)
                                            .font(.system(size: 10))
                                            .foregroundStyle(Color.secondary)
                                            .lineLimit(2)
                                    }
                                }
                            }
                        }
                    }
                    .padding(.top, 2)
                }
            }
        }
        .padding(8)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Color.secondary.opacity(0.18), lineWidth: 1)
        )
    }

    private func statusColor(_ status: String) -> Color {
        switch status {
        case "connected": return Color.green
        case "connecting": return Color.orange
        case "error": return Color.red
        default: return Color.secondary
        }
    }
}

// MARK: - Browser tab mounted via EmbeddedBrowserView.swift
