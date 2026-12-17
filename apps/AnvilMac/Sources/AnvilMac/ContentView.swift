import SwiftUI

private enum ActiveManagerModal: String, Identifiable {
    case agentsList
    case agentsWizard
    case mcpList
    case mcpEditor
    var id: String { rawValue }
}

struct ContentView: View {
    @ObservedObject var client: AnvilClient
    @Environment(\.openSettings) private var openSettings
    @State private var draftPrompt: String = ""
    @State private var showThinking: Bool = true
    @State private var showContextPopover: Bool = false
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
                if client.appUpdateInstalledOnDisk {
                    HStack(spacing: 10) {
                        Image(systemName: "arrow.triangle.2.circlepath.circle.fill")
                            .foregroundStyle(Color.accentColor)
                        Text("An updated version of Anvil was installed. Quit & relaunch for the update to take effect.")
                            .font(.callout)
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

                TranscriptScrollView(client: client, showThinking: showThinking)

                if !client.taskSteps.isEmpty {
                    Divider()
                    TaskPlanCardView(
                        steps: client.taskSteps,
                        isBusy: client.isBusy,
                        onDismiss: { client.taskSteps.removeAll() }
                    )
                }

                Divider()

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

                StatuslineBar(client: client)
            }
            .toolbar {
                ToolbarItemGroup(placement: .automatic) {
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

                    Button {
                        showContextPopover.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "gauge.medium")
                                .foregroundStyle(client.contextStats.percentUsed > 80 ? Color.orange : Color.secondary)
                            Text("\(client.contextStats.percentUsed)%")
                                .font(.caption.monospaced())
                        }
                    }
                    .help("Context window usage & compaction")
                    .popover(isPresented: $showContextPopover, arrowEdge: .bottom) {
                        ContextPopoverView(client: client, isPresented: $showContextPopover)
                    }

                    Button {
                        if client.rightPanelVisible && client.rightPanelTab == .mcp {
                            client.rightPanelVisible = false
                        } else {
                            client.openRightPanel(.mcp)
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(mcpStatusColor)
                                .frame(width: 7, height: 7)
                            Image(systemName: "puzzlepiece")
                                .font(.callout)
                            if !client.mcpServers.isEmpty {
                                Text("\(client.mcpServers.count)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(Color.secondary)
                            }
                        }
                        .accessibilityLabel("MCP Servers")
                    }
                    .help("Toggle MCP panel in right inspector (⌥⌘2)")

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

                    Button {
                        openSettings()
                    } label: {
                        Image(systemName: "gearshape")
                    }
                    .help("Open Anvil Settings (⌘,)")

                    Button {
                        withAnimation(.easeInOut(duration: 0.16)) {
                            client.toggleRightPanel()
                        }
                    } label: {
                        Image(systemName: "sidebar.trailing")
                            .foregroundStyle(client.rightPanelVisible ? Color.accentColor : Color.secondary)
                    }
                    .help("Toggle Right Panel — Files, MCP, Browser (⌥⌘I)")
                }
            }
            .inspector(isPresented: $client.rightPanelVisible) {
                RightInspectorView(client: client) { tab in
                    client.selectedSettingsTab = tab
                    openSettings()
                }
                .inspectorColumnWidth(min: 260, ideal: 320, max: 520)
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
        }
    }

    private var mcpStatusColor: Color {
        if client.mcpServers.isEmpty { return .secondary }
        if client.mcpServers.contains(where: { $0.status == "error" }) { return .red }
        if client.mcpServers.allSatisfy({ $0.status == "connected" }) { return .green }
        return .orange
    }
}
