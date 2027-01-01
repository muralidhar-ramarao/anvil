import AppKit
import SwiftUI

/// Subtle NSView-backed drag region so dragging empty areas of the custom hidden-titlebar
/// top navigation bar moves the macOS window naturally like any native app.
private struct WindowDragHandleView: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        let view = WindowDragNSView()
        DispatchQueue.main.async {
            configure(window: view.window)
        }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        DispatchQueue.main.async {
            configure(window: nsView.window)
        }
    }

    private func configure(window: NSWindow?) {
        guard let window else { return }
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.titlebarSeparatorStyle = .none
        window.styleMask.insert(.fullSizeContentView)
        window.isMovableByWindowBackground = false
    }

    private final class WindowDragNSView: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
    }
}

/// Top window navigation chrome:
/// - Left: Traffic lights clearance + Left Glass collapse toggle (⌘B) + active workspace pill
/// - Exact Window Center: Liquid Glass Search Bar (⌘K) aligned strictly to window midpoint
/// - Right: Files / MCP / Browser quick-tabs + Overflow (`⋯`) menu
struct TopWindowBarView: View {
    @ObservedObject var client: AnvilClient
    @Binding var leftPanelVisible: Bool
    @Binding var showTerminal: Bool
    @Binding var showThinking: Bool
    @Binding var searchQuery: String
    @Binding var isSearchActive: Bool
    @FocusState.Binding var isSearchFocused: Bool
    @Binding var showContextPopover: Bool
    let onSearchMoveSelection: (Int) -> Void
    let onSearchSubmit: () -> Void
    let onSearchDismiss: () -> Void
    let onOpenSettings: () -> Void

    @State private var hoveredInspectorTab: RightPanelTab? = nil

    private var activeProjectName: String {
        URL(fileURLWithPath: client.workspacePath).lastPathComponent
    }

    private var mcpStatusColor: Color {
        if client.mcpServers.isEmpty { return Color.secondary.opacity(0.6) }
        if client.mcpServers.contains(where: { $0.status == "error" }) { return Color.red }
        if client.mcpServers.allSatisfy({ $0.status == "connected" }) { return Color.green }
        return Color.orange
    }

    var body: some View {
        ZStack {
            WindowDragHandleView()

            // Left & Right clusters pinned to leading/trailing edges
            HStack(spacing: 10) {
                leftCluster
                Spacer(minLength: 16)
                rightCluster
            }
            .padding(.leading, 76) // Clear native macOS traffic light buttons
            .padding(.trailing, 12)

            // Exact window-centered Search Bar (never shifts when left/right controls change)
            centerSearchPill
        }
        .frame(height: AnvilLayoutMetrics.topBarHeight)
    }

    // MARK: - Left Controls

    private var leftCluster: some View {
        HStack(spacing: 8) {
            AnvilGlassPill(interactive: true) {
                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                        leftPanelVisible.toggle()
                    }
                } label: {
                    Image(systemName: "sidebar.leading")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(leftPanelVisible ? Color.accentColor : Color.secondary)
                        .frame(width: 30, height: 26)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(leftPanelVisible ? "Hide Projects & Sessions (⌘B)" : "Show Projects & Sessions (⌘B)")
            }

            if !leftPanelVisible {
                AnvilGlassPill {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(client.isConnected ? Color.green : Color.orange)
                            .frame(width: 6, height: 6)
                        Text(activeProjectName)
                            .font(AnvilFont.secondaryUIMedium)
                            .foregroundStyle(Color(nsColor: .labelColor))
                            .lineLimit(1)
                        if let branch = client.gitBranch {
                            Text(branch)
                                .font(AnvilFont.captionUI)
                                .foregroundStyle(Color.secondary)
                                .lineLimit(1)
                        }
                    }
                    .padding(.horizontal, 10)
                    .frame(height: 26)
                }
                .transition(.opacity.combined(with: .move(edge: .leading)))
            }
        }
    }

    // MARK: - Exact-Center Search Pill

    private var centerSearchPill: some View {
        AnvilGlassPill(interactive: !isSearchActive, highlighted: isSearchActive) {
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(isSearchActive ? Color.accentColor : Color.secondary)

                if isSearchActive {
                    TextField("Search sessions, chat, files, commands…", text: $searchQuery)
                        .textFieldStyle(.plain)
                        .font(AnvilFont.bodyUI)
                        .focused($isSearchFocused)
                        .onSubmit {
                            onSearchSubmit()
                        }
                        .onKeyPress(.downArrow) {
                            onSearchMoveSelection(1)
                            return .handled
                        }
                        .onKeyPress(.upArrow) {
                            onSearchMoveSelection(-1)
                            return .handled
                        }
                        .onKeyPress(.escape) {
                            onSearchDismiss()
                            return .handled
                        }
                } else {
                    Button {
                        isSearchActive = true
                        DispatchQueue.main.async {
                            isSearchFocused = true
                        }
                    } label: {
                        HStack {
                            Text(searchQuery.isEmpty ? "Search sessions, chat, files, commands…" : searchQuery)
                                .font(AnvilFont.bodyUI)
                                .foregroundStyle(searchQuery.isEmpty ? Color.secondary.opacity(0.78) : Color(nsColor: .labelColor))
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Spacer(minLength: 4)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }

                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(Color.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("Clear search")
                } else {
                    Text("⌘K")
                        .font(AnvilFont.badge)
                        .foregroundStyle(Color.secondary.opacity(0.75))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(Color.primary.opacity(0.06))
                        .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 28)
            .frame(minWidth: 260, idealWidth: 340, maxWidth: 400)
        }
        .help("Search sessions, chat messages, workspace files & commands (⌘K)")
    }

    // MARK: - Top-Right Inspector Tabs & Overflow Menu

    private var rightCluster: some View {
        HStack(spacing: 8) {
            // Files / MCP / Browser quick-tab glass pill
            AnvilGlassPill {
                HStack(spacing: 2) {
                    ForEach(RightPanelTab.allCases) { tab in
                        let isSelected = client.rightPanelVisible && client.rightPanelTab == tab
                        let isHovered = hoveredInspectorTab == tab
                        Button {
                            withAnimation(.spring(response: 0.26, dampingFraction: 0.86)) {
                                if client.rightPanelVisible && client.rightPanelTab == tab {
                                    client.rightPanelVisible = false
                                } else {
                                    client.openRightPanel(tab)
                                }
                            }
                        } label: {
                            ZStack(alignment: .topTrailing) {
                                Image(systemName: tab.icon)
                                    .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
                                    .foregroundStyle(
                                        isSelected
                                            ? Color.accentColor
                                            : (isHovered ? Color(nsColor: .labelColor) : Color.secondary)
                                    )
                                    .frame(width: 28, height: 24)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(
                                                isSelected
                                                    ? Color.accentColor.opacity(0.16)
                                                    : (isHovered ? Color.primary.opacity(0.07) : Color.clear)
                                            )
                                    )

                                if tab == .mcp && !client.mcpServers.isEmpty {
                                    Circle()
                                        .fill(mcpStatusColor)
                                        .frame(width: 5.5, height: 5.5)
                                        .offset(x: -4, y: 4)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(tab.label)
                        .help("\(tab.label) (\(tab.shortcutHint))")
                        .onHover { hovering in
                            hoveredInspectorTab = hovering ? tab : (hoveredInspectorTab == tab ? nil : hoveredInspectorTab)
                        }
                    }
                }
                .padding(.horizontal, 3)
                .padding(.vertical, 2)
            }

            // Bottom Split Terminal toggle pill (⌃`)
            AnvilGlassPill(interactive: true, highlighted: showTerminal) {
                Button {
                    withAnimation(.spring(response: 0.26, dampingFraction: 0.86)) {
                        showTerminal.toggle()
                    }
                } label: {
                    Image(systemName: "terminal")
                        .font(.system(size: 12, weight: showTerminal ? .semibold : .regular))
                        .foregroundStyle(showTerminal ? Color.accentColor : Color.secondary)
                        .frame(width: 28, height: 26)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(showTerminal ? "Hide Integrated Terminal (⌃`)" : "Show Integrated Terminal (⌃`)")
            }

            // Compact Context Gauge pill
            AnvilGlassPill(interactive: true) {
                Button {
                    showContextPopover.toggle()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "gauge.medium")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(client.contextStats.percentUsed > 80 ? Color.orange : Color.secondary)
                        Text("\(client.contextStats.percentUsed)%")
                            .font(AnvilFont.tabularCaption)
                            .foregroundStyle(Color(nsColor: .labelColor))
                    }
                    .padding(.horizontal, 9)
                    .frame(height: 26)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Context window usage & compaction")
                .popover(isPresented: $showContextPopover, arrowEdge: .bottom) {
                    ContextPopoverView(client: client, isPresented: $showContextPopover)
                }
            }

            // Overflow `⋯` menu for Mode, YOLO, Reasoning, MCP reload & Settings
            AnvilGlassPill(interactive: true) {
                Menu {
                    Section("Execution Mode") {
                        ForEach(client.modes.filter { $0.name != "explore" }) { mode in
                            Button {
                                client.selectMode(mode.name)
                            } label: {
                                HStack {
                                    Text(mode.badge)
                                    if client.activeMode == mode.name {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                            .disabled(!client.isConnected || client.isBusy)
                        }
                    }

                    Divider()

                    Toggle(isOn: Binding(
                        get: { client.yolo },
                        set: { client.setYolo($0) }
                    )) {
                        Label("YOLO Auto-Approve", systemImage: "bolt.shield")
                    }
                    .disabled(!client.isConnected)

                    Toggle(isOn: Binding(
                        get: { client.verifyToolResponses },
                        set: { client.setVerifyToolResponses($0) }
                    )) {
                        Label("Verify Tool Answers", systemImage: "checkmark.shield")
                    }
                    .disabled(!client.isConnected)

                    Toggle(isOn: $showThinking) {
                        Label("Show Reasoning Blocks", systemImage: "brain.head.profile")
                    }

                    Divider()

                    Button {
                        client.sendUserInput("/compact")
                    } label: {
                        Label("Compact Context", systemImage: "arrow.down.right.and.arrow.up.left")
                    }
                    .disabled(!client.isConnected || client.isBusy)

                    Button {
                        client.reloadMcp()
                    } label: {
                        Label("Reload MCP Servers", systemImage: "arrow.clockwise")
                    }
                    .disabled(!client.isConnected)

                    Divider()

                    Button {
                        onOpenSettings()
                    } label: {
                        Label("Settings…", systemImage: "gearshape")
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Color.secondary)
                        .frame(width: 28, height: 26)
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("More controls (Mode, YOLO, Reasoning, MCP)")
            }
        }
    }
}
