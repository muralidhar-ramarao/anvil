import SwiftUI

private enum ActiveManagerModal: String, Identifiable {
    case agentsList
    case agentsWizard
    case mcpList
    case mcpEditor
    var id: String { rawValue }
}

extension Notification.Name {
    static let anvilToggleLeftGlass = Notification.Name("anvil.toggleLeftGlass")
    static let anvilFocusTopSearch = Notification.Name("anvil.focusTopSearch")
    static let anvilToggleTerminal = Notification.Name("anvil.toggleTerminal")
}

struct ContentView: View {
    @ObservedObject var client: AnvilClient
    @Environment(\.openSettings) private var openSettings

    @StateObject private var terminalManager = TerminalManager()
    @StateObject private var workspaceFileIndex = WorkspaceFileIndex()

    @State private var draftPrompt: String = ""
    @State private var showThinking: Bool = true
    @State private var showContextPopover: Bool = false
    @State private var activeModal: ActiveManagerModal? = nil

    // Top-center unified search state
    @State private var topSearchQuery: String = ""
    @State private var searchSelectedIndex: Int = 0
    @State private var isSearchActive: Bool = false
    @FocusState private var isTopSearchFocused: Bool
    @State private var scrollTargetEntryId: String? = nil
    @State private var highlightedEntryId: String? = nil

    // Persisted 3-segment Liquid Glass + center terminal split layout state
    @AppStorage("anvil.leftGlassVisible") private var leftPanelVisible: Bool = true
    @AppStorage("anvil.leftGlassWidth") private var leftPanelWidth: Double = Double(AnvilLayoutMetrics.defaultLeftWidth)
    @AppStorage("anvil.projectsSubWidth") private var projectsSubWidth: Double = Double(AnvilLayoutMetrics.defaultProjectsSubWidth)
    @AppStorage("anvil.rightGlassWidth") private var rightPanelWidth: Double = Double(AnvilLayoutMetrics.defaultRightWidth)
    @AppStorage("anvil.terminalVisible") private var showTerminal: Bool = false
    @AppStorage("anvil.terminalHeightRatio") private var terminalHeightRatio: Double = Double(AnvilLayoutMetrics.defaultTerminalRatio)

    @State private var leftDragStartWidth: CGFloat? = nil
    @State private var rightDragStartWidth: CGFloat? = nil
    @State private var terminalDragStartHeight: CGFloat? = nil

    private var unifiedSearchResults: [UnifiedSearchItem] {
        let msgInputs: [UnifiedSearchMessageInput] = client.entries.compactMap { entry in
            switch entry.kind {
            case .user:
                return UnifiedSearchMessageInput(id: entry.id, senderLabel: "You", text: entry.text, timestamp: entry.timestamp)
            case .assistant:
                return UnifiedSearchMessageInput(id: entry.id, senderLabel: "Anvil", text: entry.text, timestamp: entry.timestamp)
            default:
                return nil
            }
        }
        return UnifiedSearchEngine.search(
            query: topSearchQuery,
            sessions: client.sessions,
            messages: msgInputs,
            workspaceFiles: workspaceFileIndex.files,
            slashCommands: client.slashCommands,
            activeMode: client.activeMode
        )
    }

    var body: some View {
        ZStack(alignment: .top) {
            AnvilWindowBackdrop()

            VStack(spacing: 0) {
                TopWindowBarView(
                    client: client,
                    leftPanelVisible: $leftPanelVisible,
                    showTerminal: $showTerminal,
                    showThinking: $showThinking,
                    searchQuery: $topSearchQuery,
                    isSearchActive: $isSearchActive,
                    isSearchFocused: $isTopSearchFocused,
                    showContextPopover: $showContextPopover,
                    onSearchMoveSelection: { delta in
                        let count = unifiedSearchResults.count
                        guard count > 0 else { return }
                        searchSelectedIndex = (searchSelectedIndex + delta + count) % count
                    },
                    onSearchSubmit: {
                        let results = unifiedSearchResults
                        guard !results.isEmpty else { return }
                        let idx = min(max(0, searchSelectedIndex), results.count - 1)
                        executeSearchItem(results[idx])
                    },
                    onSearchDismiss: {
                        dismissSearch()
                    },
                    onOpenSettings: {
                        openSettings()
                    }
                )

                GeometryReader { geo in
                    let effectiveRightWidth: CGFloat = client.rightPanelVisible
                        ? AnvilLayoutMetrics.clampRightWidth(
                            CGFloat(rightPanelWidth),
                            windowWidth: geo.size.width,
                            leftWidth: leftPanelVisible ? CGFloat(leftPanelWidth) : 0
                        )
                        : 0
                    let effectiveLeftWidth: CGFloat = leftPanelVisible
                        ? AnvilLayoutMetrics.clampLeftWidth(
                            CGFloat(leftPanelWidth),
                            windowWidth: geo.size.width,
                            rightWidth: effectiveRightWidth
                        )
                        : 0

                    HStack(spacing: 0) {
                        // Segment 1: Collapsible Glass Left (Projects | Sessions)
                        if leftPanelVisible {
                            GlassLeftSegmentView(
                                client: client,
                                searchQuery: $topSearchQuery,
                                projectsSubWidth: Binding(
                                    get: { CGFloat(projectsSubWidth) },
                                    set: { projectsSubWidth = Double($0) }
                                ),
                                totalWidth: effectiveLeftWidth,
                                onOpenSettings: { openSettings() }
                            )
                            .frame(width: effectiveLeftWidth)
                            .transition(.move(edge: .leading).combined(with: .opacity))

                            GlassPaneResizeHandle(
                                onDragChanged: { delta in
                                    if leftDragStartWidth == nil {
                                        leftDragStartWidth = effectiveLeftWidth
                                    }
                                    let proposed = (leftDragStartWidth ?? effectiveLeftWidth) + delta
                                    leftPanelWidth = Double(
                                        AnvilLayoutMetrics.clampLeftWidth(
                                            proposed,
                                            windowWidth: geo.size.width,
                                            rightWidth: effectiveRightWidth
                                        )
                                    )
                                },
                                onDragEnded: {
                                    leftDragStartWidth = nil
                                },
                                onDoubleClick: {
                                    withAnimation(.easeInOut(duration: 0.16)) {
                                        leftPanelWidth = Double(AnvilLayoutMetrics.defaultLeftWidth)
                                    }
                                }
                            )
                        }

                        // Segment 2: Glass Center (Sticky Session Header + Chat / Adjustable Bottom Terminal)
                        AnvilGlassSegment(elevated: true) {
                            GeometryReader { centerGeo in
                                let usableHeight = max(360, centerGeo.size.height - 76)
                                let clampedTerminalHeight = AnvilLayoutMetrics.clampTerminalHeight(
                                    usableHeight * CGFloat(terminalHeightRatio),
                                    totalCenterHeight: usableHeight
                                )

                                VStack(spacing: 0) {
                                    StickySessionHeaderView(client: client)

                                    Divider().opacity(0.45)

                                    if client.appUpdateInstalledOnDisk {
                                        HStack(spacing: 10) {
                                            Image(systemName: "arrow.triangle.2.circlepath.circle.fill")
                                                .foregroundStyle(Color.accentColor)
                                            Text("An updated version of Anvil was installed. Quit & relaunch for the update to take effect.")
                                                .font(AnvilFont.bodyUI)
                                                .lineLimit(2)
                                            Spacer()
                                            Button("Later") {
                                                client.appUpdateInstalledOnDisk = false
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                            Button("Quit & Relaunch") {
                                                client.relaunchApp()
                                            }
                                            .buttonStyle(.borderedProminent)
                                            .controlSize(.small)
                                        }
                                        .padding(10)
                                        .background(Color.accentColor.opacity(0.12))
                                    }

                                    if let err = client.connectionError {
                                        HStack {
                                            Image(systemName: "exclamationmark.triangle.fill")
                                                .foregroundStyle(Color.red)
                                            Text(err)
                                                .font(AnvilFont.bodyUI)
                                                .lineLimit(3)
                                            Spacer()
                                            Button("Reconnect") { client.connect() }
                                                .buttonStyle(.borderedProminent)
                                        }
                                        .padding(10)
                                        .background(Color.red.opacity(0.12))
                                    }

                                    // Top portion of Glass Center: Chat Transcript + Task Plan + Composer
                                    VStack(spacing: 0) {
                                        TranscriptScrollView(
                                            client: client,
                                            showThinking: showThinking,
                                            scrollTargetEntryId: scrollTargetEntryId,
                                            highlightedEntryId: highlightedEntryId,
                                            onScrollTargetHandled: {
                                                scrollTargetEntryId = nil
                                            }
                                        )

                                        if !client.taskSteps.isEmpty {
                                            Divider().opacity(0.45)
                                            TaskPlanCardView(
                                                steps: client.taskSteps,
                                                isBusy: client.isBusy,
                                                onDismiss: { client.taskSteps.removeAll() }
                                            )
                                        }

                                        Divider().opacity(0.45)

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
                                    }
                                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                                    // Bottom adjustable split: VS Code–style multi-tab SwiftTerm terminal
                                    if showTerminal {
                                        GlassHorizontalSplitHandle(
                                            onDragChanged: { deltaY in
                                                if terminalDragStartHeight == nil {
                                                    terminalDragStartHeight = clampedTerminalHeight
                                                }
                                                let proposed = (terminalDragStartHeight ?? clampedTerminalHeight) - deltaY
                                                if proposed < 95 {
                                                    withAnimation(.spring(response: 0.24, dampingFraction: 0.88)) {
                                                        showTerminal = false
                                                    }
                                                    terminalDragStartHeight = nil
                                                    return
                                                }
                                                let nextHeight = AnvilLayoutMetrics.clampTerminalHeight(
                                                    proposed,
                                                    totalCenterHeight: usableHeight
                                                )
                                                terminalHeightRatio = Double(nextHeight / max(1, usableHeight))
                                            },
                                            onDragEnded: {
                                                terminalDragStartHeight = nil
                                            },
                                            onDoubleClick: {
                                                withAnimation(.easeInOut(duration: 0.16)) {
                                                    terminalHeightRatio = Double(AnvilLayoutMetrics.defaultTerminalRatio)
                                                }
                                            }
                                        )

                                        TerminalPanelView(
                                            manager: terminalManager,
                                            activeWorkspacePath: client.workspacePath,
                                            onSendToChat: { snippet in
                                                if draftPrompt.isEmpty {
                                                    draftPrompt = snippet + "\n"
                                                } else {
                                                    draftPrompt += "\n\n" + snippet + "\n"
                                                }
                                            },
                                            onClosePanel: {
                                                withAnimation(.spring(response: 0.24, dampingFraction: 0.88)) {
                                                    showTerminal = false
                                                }
                                            }
                                        )
                                        .frame(height: clampedTerminalHeight)
                                        .transition(.move(edge: .bottom).combined(with: .opacity))
                                    }

                                    Divider().opacity(0.45)

                                    StatuslineBar(client: client)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)

                        // Segment 3: Collapsible Glass Right (Files / MCP / Browser)
                        if client.rightPanelVisible {
                            GlassPaneResizeHandle(
                                onDragChanged: { delta in
                                    if rightDragStartWidth == nil {
                                        rightDragStartWidth = effectiveRightWidth
                                    }
                                    let proposed = (rightDragStartWidth ?? effectiveRightWidth) - delta
                                    rightPanelWidth = Double(
                                        AnvilLayoutMetrics.clampRightWidth(
                                            proposed,
                                            windowWidth: geo.size.width,
                                            leftWidth: effectiveLeftWidth
                                        )
                                    )
                                },
                                onDragEnded: {
                                    rightDragStartWidth = nil
                                },
                                onDoubleClick: {
                                    withAnimation(.easeInOut(duration: 0.16)) {
                                        rightPanelWidth = Double(AnvilLayoutMetrics.defaultRightWidth)
                                    }
                                }
                            )

                            AnvilGlassSegment {
                                RightInspectorView(
                                    client: client,
                                    showTabBar: false
                                ) { tab in
                                    client.selectedSettingsTab = tab
                                    openSettings()
                                }
                            }
                            .frame(width: effectiveRightWidth)
                            .transition(.move(edge: .trailing).combined(with: .opacity))
                        }
                    }
                    .padding(.horizontal, AnvilLayoutMetrics.outerPadding)
                    .padding(.bottom, AnvilLayoutMetrics.outerPadding)
                    .padding(.top, 2)
                }
            }
            .ignoresSafeArea(.container, edges: .top)

            // Floating Exact-Center Unified Search Popover (⌘K)
            if isSearchActive {
                Color.black.opacity(0.001)
                    .ignoresSafeArea()
                    .padding(.top, AnvilLayoutMetrics.topBarHeight)
                    .onTapGesture {
                        dismissSearch()
                    }

                UnifiedSearchPopoverView(
                    results: unifiedSearchResults,
                    selectedIndex: $searchSelectedIndex,
                    query: topSearchQuery,
                    onSelect: { item in
                        executeSearchItem(item)
                    },
                    onDismiss: {
                        dismissSearch()
                    }
                )
                .padding(.top, AnvilLayoutMetrics.topBarHeight + 2)
                .ignoresSafeArea(.container, edges: .top)
                .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .top)))
                .zIndex(20)
            }
        }
        .animation(.easeOut(duration: 0.14), value: isSearchActive)
        .onChange(of: topSearchQuery) { _, _ in
            searchSelectedIndex = 0
        }
        .onChange(of: client.workspacePath) { _, newPath in
            workspaceFileIndex.ensureIndexed(rootPath: newPath)
        }
        .onReceive(NotificationCenter.default.publisher(for: .anvilToggleLeftGlass)) { _ in
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                leftPanelVisible.toggle()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .anvilFocusTopSearch)) { _ in
            workspaceFileIndex.ensureIndexed(rootPath: client.workspacePath)
            searchSelectedIndex = 0
            isSearchActive = true
            DispatchQueue.main.async {
                isTopSearchFocused = true
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .anvilToggleTerminal)) { _ in
            withAnimation(.spring(response: 0.26, dampingFraction: 0.86)) {
                showTerminal.toggle()
            }
        }
        .onChange(of: client.pendingComposerInsertion) { _, insertion in
            guard let text = insertion, !text.isEmpty else { return }
            if draftPrompt.isEmpty {
                draftPrompt = text + " "
            } else if draftPrompt.hasSuffix(" ") || draftPrompt.hasSuffix("\n") {
                draftPrompt += text + " "
            } else {
                draftPrompt += " " + text + " "
            }
            client.pendingComposerInsertion = nil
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
            workspaceFileIndex.ensureIndexed(rootPath: client.workspacePath)
        }
        .onDisappear {
            terminalManager.closeAllTabs()
        }
    }

    private func dismissSearch() {
        isSearchActive = false
        isTopSearchFocused = false
    }

    private func executeSearchItem(_ item: UnifiedSearchItem) {
        isSearchActive = false
        isTopSearchFocused = false
        switch item.payload {
        case .switchSession(let sessionId):
            topSearchQuery = ""
            if client.isConnected && sessionId != client.sessionId {
                client.switchSession(sessionId)
            }
        case .jumpToMessage(let entryId):
            scrollTargetEntryId = entryId
            highlightedEntryId = entryId
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) {
                if highlightedEntryId == entryId {
                    highlightedEntryId = nil
                }
            }
        case .insertFileReference(let relativePath):
            topSearchQuery = ""
            let ref = "@\(relativePath)"
            if draftPrompt.isEmpty {
                draftPrompt = ref + " "
            } else if draftPrompt.hasSuffix(" ") || draftPrompt.hasSuffix("\n") {
                draftPrompt += ref + " "
            } else {
                draftPrompt += " " + ref + " "
            }
        case .runSlashCommand(let command):
            topSearchQuery = ""
            client.sendUserInput(command)
        case .toggleTerminal:
            topSearchQuery = ""
            withAnimation(.spring(response: 0.26, dampingFraction: 0.86)) {
                showTerminal.toggle()
            }
        case .newSession:
            topSearchQuery = ""
            client.switchSession(nil)
        case .toggleLeftSidebar:
            topSearchQuery = ""
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                leftPanelVisible.toggle()
            }
        case .openInspector(let tab):
            topSearchQuery = ""
            withAnimation(.spring(response: 0.26, dampingFraction: 0.86)) {
                client.openRightPanel(tab)
            }
        case .openSettings:
            topSearchQuery = ""
            openSettings()
        case .switchMode(let mode):
            topSearchQuery = ""
            client.selectMode(mode)
        }
    }
}
