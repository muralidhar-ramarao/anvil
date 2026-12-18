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
}

struct ContentView: View {
    @ObservedObject var client: AnvilClient
    @Environment(\.openSettings) private var openSettings

    @State private var draftPrompt: String = ""
    @State private var showThinking: Bool = true
    @State private var showContextPopover: Bool = false
    @State private var activeModal: ActiveManagerModal? = nil
    @State private var topSearchQuery: String = ""
    @FocusState private var isTopSearchFocused: Bool

    // Persisted 3-segment Liquid Glass layout state
    @AppStorage("anvil.leftGlassVisible") private var leftPanelVisible: Bool = true
    @AppStorage("anvil.leftGlassWidth") private var leftPanelWidth: Double = Double(AnvilLayoutMetrics.defaultLeftWidth)
    @AppStorage("anvil.projectsSubWidth") private var projectsSubWidth: Double = Double(AnvilLayoutMetrics.defaultProjectsSubWidth)
    @AppStorage("anvil.rightGlassWidth") private var rightPanelWidth: Double = Double(AnvilLayoutMetrics.defaultRightWidth)

    @State private var leftDragStartWidth: CGFloat? = nil
    @State private var rightDragStartWidth: CGFloat? = nil

    var body: some View {
        ZStack {
            AnvilWindowBackdrop()

            VStack(spacing: 0) {
                TopWindowBarView(
                    client: client,
                    leftPanelVisible: $leftPanelVisible,
                    showThinking: $showThinking,
                    searchQuery: $topSearchQuery,
                    isSearchFocused: $isTopSearchFocused,
                    showContextPopover: $showContextPopover,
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

                        // Segment 2: Glass Center (Sticky Session Header + Chat + Composer)
                        AnvilGlassSegment(elevated: true) {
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

                                TranscriptScrollView(client: client, showThinking: showThinking)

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

                                Divider().opacity(0.45)

                                StatuslineBar(client: client)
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
        }
        .onReceive(NotificationCenter.default.publisher(for: .anvilToggleLeftGlass)) { _ in
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                leftPanelVisible.toggle()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .anvilFocusTopSearch)) { _ in
            if !leftPanelVisible {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                    leftPanelVisible = true
                }
            }
            isTopSearchFocused = true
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
        }
    }
}
