import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Rich Prompt Composer (with Model, Effort & Upload Bar Below Input)

struct ComposerView: View {
    @ObservedObject var client: AnvilClient
    @Binding var draft: String
    let onSend: () -> Void
    let onOpenAgents: (Bool) -> Void
    let onOpenMcp: (Bool) -> Void
    @State private var isDropTargeted: Bool = false
    @State private var selectedSlashIndex: Int = 0
    @State private var dismissedSlashDraft: String? = nil

    private var slashQuery: String? {
        SlashCommandMatcher.extractQuery(from: draft, dismissedDraft: dismissedSlashDraft)
    }

    private var filteredSlashCommands: [SlashCommandItem] {
        guard let query = slashQuery else { return [] }
        return SlashCommandMatcher.filter(commands: client.slashCommands, query: query)
    }

    private var showSlashPalette: Bool {
        slashQuery != nil && !filteredSlashCommands.isEmpty
    }

    private func applySlashCommand(_ cmd: SlashCommandItem, autoExecute: Bool) {
        if autoExecute && !cmd.takesArguments {
            draft = "/\(cmd.name)"
            dismissedSlashDraft = nil
            selectedSlashIndex = 0
            onSend()
        } else {
            let filled = cmd.takesArguments ? "/\(cmd.name) " : "/\(cmd.name)"
            draft = filled
            dismissedSlashDraft = filled
            selectedSlashIndex = 0
        }
    }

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
        if client.mcpServers.allSatisfy({ $0.status == "connected" }) { return .green }
        return .orange
    }

    private var activeDiscoveredModel: DiscoveredModel? {
        client.discoveredModels.first(where: { $0.id == client.activeModel })
    }

    private var activeModelProviderId: String {
        String(client.activeModel.split(separator: "/").first ?? "")
    }

    private var activeModelUpgradeUrl: URL? {
        if let raw = activeDiscoveredModel?.upgradeUrl, let url = URL(string: raw) {
            return url
        }
        if let prov = client.providers.first(where: { $0.providerId == activeModelProviderId }),
           !prov.isLocal,
           let raw = prov.consoleUrl,
           let url = URL(string: raw) {
            return url
        }
        return nil
    }

    private var modelHealthColor: Color {
        if activeDiscoveredModel?.tierLocked == true {
            return Color.orange
        }
        switch client.modelHealthStatus {
        case "ready": return Color.green
        case "checking": return Color.orange
        case "unauthenticated", "not_found", "unreachable", "error": return Color.red
        default: return Color.secondary.opacity(0.5)
        }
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
                    Text(activity).font(.caption).foregroundStyle(Color.orange)
                    Spacer()
                }
            }

            if !client.queuedMessages.isEmpty {
                QueuedMessagesBarView(client: client)
            }

            if showSlashPalette {
                SlashCommandPaletteView(
                    commands: filteredSlashCommands,
                    selectedIndex: min(selectedSlashIndex, max(0, filteredSlashCommands.count - 1)),
                    onHover: { idx in selectedSlashIndex = idx },
                    onSelect: { cmd in applySlashCommand(cmd, autoExecute: !cmd.takesArguments) }
                )
            }

            VStack(spacing: 0) {
                if !client.pendingAttachments.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(client.pendingAttachments) { att in
                                HStack(spacing: 5) {
                                    Image(systemName: att.kind == .image ? "photo" : "doc.text")
                                        .font(.caption2)
                                        .foregroundStyle(att.kind == .image ? Color.purple : Color.cyan)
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

                // Multiline prompt input (Enter sends, Option+Enter inserts newline)
                ZStack(alignment: .topLeading) {
                    if draft.isEmpty {
                        Text(client.isBusy
                             ? "Type a follow-up to queue… (↩ to queue, ⌥↩ for newline)"
                             : "Ask Anvil anything… (↩ to send, ⌥↩ for newline, / for commands, @file or drop files)")
                            .font(.body)
                            .foregroundStyle(Color.secondary.opacity(0.6))
                            .padding(.horizontal, 11)
                            .padding(.vertical, 9)
                            .allowsHitTesting(false)
                    }

                    ComposerTextView(
                        text: $draft,
                        isSlashPaletteVisible: showSlashPalette,
                        onPlainReturn: {
                            if showSlashPalette {
                                let idx = min(selectedSlashIndex, filteredSlashCommands.count - 1)
                                let cmd = filteredSlashCommands[idx]
                                applySlashCommand(cmd, autoExecute: !cmd.takesArguments)
                            } else if canSend {
                                onSend()
                            }
                        },
                        onSlashUp: {
                            guard showSlashPalette else { return false }
                            let count = filteredSlashCommands.count
                            selectedSlashIndex = (selectedSlashIndex - 1 + count) % count
                            return true
                        },
                        onSlashDown: {
                            guard showSlashPalette else { return false }
                            let count = filteredSlashCommands.count
                            selectedSlashIndex = (selectedSlashIndex + 1) % count
                            return true
                        },
                        onSlashTab: {
                            guard showSlashPalette else { return false }
                            let idx = min(selectedSlashIndex, filteredSlashCommands.count - 1)
                            applySlashCommand(filteredSlashCommands[idx], autoExecute: false)
                            return true
                        },
                        onSlashEscape: {
                            guard showSlashPalette else { return false }
                            dismissedSlashDraft = draft
                            return true
                        }
                    )
                    .frame(minHeight: 46, maxHeight: 140)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 4)
                    .onChange(of: draft) { _, newValue in
                        if dismissedSlashDraft != nil && dismissedSlashDraft != newValue {
                            dismissedSlashDraft = nil
                        }
                        selectedSlashIndex = 0
                    }
                }

                Divider()
                    .opacity(0.6)

                HStack(spacing: 6) {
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

                    // Agent selector dropdown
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

                    // Model dropdown (populated live from connected cloud & local provider endpoints)
                    Menu {
                        if client.discoveredModels.isEmpty {
                            Text("No connected providers — Sign in via Settings (⌘,)")
                                .foregroundStyle(Color.secondary)
                        } else {
                            let grouped = Dictionary(grouping: client.discoveredModels, by: { $0.provider })
                            let sortedProviders = grouped.keys.sorted()
                            if sortedProviders.count == 1, let onlyProv = sortedProviders.first {
                                ForEach((grouped[onlyProv] ?? []).prefix(40)) { m in
                                    Button {
                                        client.selectModel(m.id)
                                    } label: {
                                        if m.tierLocked {
                                            Label(m.menuRowTitle(useFullId: true), systemImage: "lock.fill")
                                        } else if m.id == client.activeModel {
                                            Label(m.menuRowTitle(useFullId: true), systemImage: "checkmark")
                                        } else {
                                            Text(m.menuRowTitle(useFullId: true))
                                        }
                                    }
                                }
                            } else {
                                ForEach(sortedProviders, id: \.self) { prov in
                                    Menu(prov.capitalized) {
                                        ForEach((grouped[prov] ?? []).prefix(40)) { m in
                                            Button {
                                                client.selectModel(m.id)
                                            } label: {
                                                if m.tierLocked {
                                                    Label(m.menuRowTitle(), systemImage: "lock.fill")
                                                } else if m.id == client.activeModel {
                                                    Label(m.menuRowTitle(), systemImage: "checkmark")
                                                } else {
                                                    Text(m.menuRowTitle())
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Divider()
                        if let lockReason = activeDiscoveredModel?.tierLockReason {
                            Text(lockReason)
                                .foregroundStyle(Color.orange)
                        } else if !client.modelHealthMessage.isEmpty {
                            Text(client.modelHealthMessage)
                                .foregroundStyle(Color.secondary)
                        }
                        if let upgradeUrl = activeModelUpgradeUrl {
                            Button {
                                NSWorkspace.shared.open(upgradeUrl)
                            } label: {
                                Label("Get / Upgrade Paid API Key…", systemImage: "key.fill")
                            }
                        }
                        Button {
                            client.checkModelHealth(warmUp: true)
                        } label: {
                            Label("Warm Up & Verify Active Model", systemImage: "flame")
                        }
                        Button {
                            client.refreshModels()
                        } label: {
                            Label("Refresh Live Models", systemImage: "arrow.clockwise")
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(modelHealthColor)
                                .frame(width: 6, height: 6)
                            if activeDiscoveredModel?.tierLocked == true {
                                Image(systemName: "lock.fill")
                                    .font(.caption2)
                                    .foregroundStyle(Color.orange)
                            } else {
                                Image(systemName: "cpu")
                                    .font(.caption)
                                    .foregroundStyle(Color.secondary)
                            }
                            Text(compactModelLabel)
                                .font(.caption)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .frame(maxWidth: 165, alignment: .leading)
                            if let badge = activeDiscoveredModel?.tierBadgeText {
                                let isPaid = activeDiscoveredModel?.isPaidBadge == true
                                Text(badge)
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(isPaid ? Color.orange : Color.green)
                                    .padding(.horizontal, 4)
                                    .padding(.vertical, 1)
                                    .background(isPaid ? Color.orange.opacity(0.14) : Color.green.opacity(0.14))
                                    .clipShape(Capsule())
                            }
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(Color.secondary.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                    .menuStyle(.borderlessButton)
                    .fixedSize()
                    .disabled(!client.isConnected || client.isBusy)
                    .help(
                        activeDiscoveredModel?.tierLockReason
                            ?? (activeDiscoveredModel?.isPaidBadge == true
                                ? "Using paid model \(client.activeModel) — billed to your \(activeModelProviderId.capitalized) API key"
                                : (client.modelHealthMessage.isEmpty ? "Model: \(client.activeModel)" : "\(client.activeModel) — \(client.modelHealthMessage)"))
                    )

                    if let upgradeUrl = activeModelUpgradeUrl {
                        let isLocked = activeDiscoveredModel?.tierLocked == true
                        Button {
                            NSWorkspace.shared.open(upgradeUrl)
                        } label: {
                            Image(systemName: "key.fill")
                                .font(.caption2)
                                .foregroundStyle(isLocked ? Color.orange : Color.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 5)
                                .background(isLocked ? Color.orange.opacity(0.14) : Color.secondary.opacity(0.08))
                                .clipShape(RoundedRectangle(cornerRadius: 6))
                        }
                        .buttonStyle(.plain)
                        .help(
                            isLocked
                                ? "Paid API key required — click to enable billing or get a paid API key for \(activeModelProviderId.capitalized)"
                                : "Get Paid API Key / Manage Billing for \(activeModelProviderId.capitalized)"
                        )
                    }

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

                    // MCP servers selector dropdown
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
                        if canSend {
                            Button {
                                onSend()
                            } label: {
                                Label("Queue", systemImage: "text.badge.plus")
                                    .font(.caption.bold())
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .help("Add message to queue (runs automatically when current turn finishes)")
                        }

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

// MARK: - AppKit Multiline Composer TextView

private final class AnvilComposerNSTextView: NSTextView {
    var onPlainReturn: (() -> Void)?
    var onSlashUp: (() -> Bool)?
    var onSlashDown: (() -> Bool)?
    var onSlashTab: (() -> Bool)?
    var onSlashEscape: (() -> Bool)?

    override func keyDown(with event: NSEvent) {
        // Respect IME composition (e.g. CJK / accented dead keys) so Return commits composition first
        if hasMarkedText() {
            super.keyDown(with: event)
            return
        }

        let mods = event.modifierFlags.intersection([.shift, .option, .command, .control])
        switch event.keyCode {
        case 36, 76: // Return / Keypad Enter
            if mods.contains(.option) || mods.contains(.shift) {
                insertNewlineIgnoringFieldEditor(nil)
                return
            }
            if mods.isEmpty || mods == .command {
                onPlainReturn?()
                return
            }
        case 126: // Up arrow
            if mods.isEmpty, onSlashUp?() == true { return }
        case 125: // Down arrow
            if mods.isEmpty, onSlashDown?() == true { return }
        case 48: // Tab
            if mods.isEmpty, onSlashTab?() == true { return }
        case 53: // Escape
            if mods.isEmpty, onSlashEscape?() == true { return }
        default:
            break
        }
        super.keyDown(with: event)
    }
}

private struct ComposerTextView: NSViewRepresentable {
    @Binding var text: String
    let isSlashPaletteVisible: Bool
    let onPlainReturn: () -> Void
    let onSlashUp: () -> Bool
    let onSlashDown: () -> Bool
    let onSlashTab: () -> Bool
    let onSlashEscape: () -> Bool

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.borderType = .noBorder

        let textView = AnvilComposerNSTextView()
        textView.delegate = context.coordinator
        textView.isRichText = false
        textView.importsGraphics = false
        textView.allowsUndo = true
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isAutomaticTextReplacementEnabled = false
        textView.drawsBackground = false
        textView.font = NSFont.systemFont(ofSize: NSFont.systemFontSize)
        textView.textColor = NSColor.labelColor
        textView.insertionPointColor = NSColor.labelColor
        textView.textContainerInset = NSSize(width: 2, height: 5)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.containerSize = NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
        textView.string = text

        bindCallbacks(textView)
        scrollView.documentView = textView
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let textView = scrollView.documentView as? AnvilComposerNSTextView else { return }
        bindCallbacks(textView)
        if textView.string != text {
            textView.string = text
            textView.setSelectedRange(NSRange(location: (text as NSString).length, length: 0))
        }
    }

    private func bindCallbacks(_ textView: AnvilComposerNSTextView) {
        textView.onPlainReturn = onPlainReturn
        textView.onSlashUp = onSlashUp
        textView.onSlashDown = onSlashDown
        textView.onSlashTab = onSlashTab
        textView.onSlashEscape = onSlashEscape
    }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: ComposerTextView

        init(_ parent: ComposerTextView) {
            self.parent = parent
        }

        func textDidChange(_ notification: Notification) {
            guard let tv = notification.object as? NSTextView else { return }
            let updated = tv.string
            if parent.text != updated {
                parent.text = updated
            }
        }
    }
}

// MARK: - Queued Messages & Slash Command Palette

private struct QueuedMessagesBarView: View {
    @ObservedObject var client: AnvilClient
    @State private var editingId: String? = nil
    @State private var editDraft: String = ""

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "tray.full.fill")
                    .font(.caption2)
                    .foregroundStyle(Color.accentColor)
                Text("Queued Messages (\(client.queuedMessages.count))")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Color.secondary)
                Spacer()
                if client.queuedMessages.count > 1 {
                    Button("Clear All") {
                        editingId = nil
                        client.clearQueue()
                    }
                    .buttonStyle(.borderless)
                    .font(.caption2)
                    .foregroundStyle(Color.secondary)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color(nsColor: .controlBackgroundColor))

            Divider()

            VStack(spacing: 4) {
                ForEach(Array(client.queuedMessages.enumerated()), id: \.element.id) { idx, item in
                    if editingId == item.id {
                        HStack(spacing: 6) {
                            Text("#\(idx + 1)")
                                .font(.caption2.monospaced())
                                .foregroundStyle(Color.secondary)
                            TextField("Edit queued message…", text: $editDraft)
                                .textFieldStyle(.roundedBorder)
                                .font(.caption)
                                .onSubmit {
                                    client.updateQueuedMessage(id: item.id, text: editDraft)
                                    editingId = nil
                                }
                            Button("Save") {
                                client.updateQueuedMessage(id: item.id, text: editDraft)
                                editingId = nil
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.mini)
                            Button("Cancel") {
                                editingId = nil
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                    } else {
                        HStack(spacing: 6) {
                            Text("#\(idx + 1)")
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(Color.accentColor)

                            Text(item.text.isEmpty ? "Inspect \(item.attachments.count) attachment(s)" : item.text)
                                .font(.caption)
                                .foregroundStyle(Color.primary)
                                .lineLimit(2)

                            if !item.attachments.isEmpty {
                                Label("\(item.attachments.count)", systemImage: "paperclip")
                                    .font(.caption2)
                                    .foregroundStyle(Color.secondary)
                            }

                            Spacer(minLength: 4)

                            if idx > 0 {
                                Button {
                                    client.moveQueuedMessageUp(id: item.id)
                                } label: {
                                    Image(systemName: "arrow.up")
                                        .font(.caption2)
                                }
                                .buttonStyle(.borderless)
                                .help("Move earlier in queue")
                            }

                            Button {
                                editingId = item.id
                                editDraft = item.text
                            } label: {
                                Image(systemName: "pencil")
                                    .font(.caption2)
                            }
                            .buttonStyle(.borderless)
                            .help("Edit queued message")

                            Button {
                                editingId = nil
                                client.sendQueuedNow(id: item.id)
                            } label: {
                                Label("Send Now", systemImage: "paperplane.fill")
                                    .font(.caption2)
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.mini)
                            .help(client.isBusy ? "Interrupt current turn and send this message immediately" : "Send this queued message now")

                            Button {
                                if editingId == item.id { editingId = nil }
                                client.removeQueuedMessage(id: item.id)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption2)
                                    .foregroundStyle(Color.secondary)
                            }
                            .buttonStyle(.borderless)
                            .help("Remove from queue")
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(Color(nsColor: .textBackgroundColor).opacity(0.65))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                }
            }
            .padding(6)
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Color.accentColor.opacity(0.32), lineWidth: 1)
        )
    }
}

private struct SlashCommandPaletteView: View {
    let commands: [SlashCommandItem]
    let selectedIndex: Int
    let onHover: (Int) -> Void
    let onSelect: (SlashCommandItem) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label("Slash Commands", systemImage: "command")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Color.secondary)
                Spacer()
                Text("↑↓ navigate • ↵ select • Tab complete • Esc close")
                    .font(.system(size: 10))
                    .foregroundStyle(Color.secondary.opacity(0.8))
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(Color(nsColor: .controlBackgroundColor))

            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(commands.enumerated()), id: \.element.id) { idx, cmd in
                            let isSelected = idx == selectedIndex
                            Button {
                                onSelect(cmd)
                            } label: {
                                HStack(alignment: .center, spacing: 8) {
                                    Text("/\(cmd.name)")
                                        .font(.callout.monospaced().weight(.semibold))
                                        .foregroundStyle(isSelected ? Color.accentColor : Color.primary)
                                        .lineLimit(1)

                                    if let hint = cmd.argumentHint {
                                        Text(hint)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(Color.secondary)
                                            .lineLimit(1)
                                    }

                                    Text(cmd.description)
                                        .font(.caption)
                                        .foregroundStyle(Color.secondary)
                                        .lineLimit(1)
                                        .truncationMode(.tail)

                                    Spacer(minLength: 4)

                                    if cmd.source != "builtin" {
                                        Text(cmd.source.uppercased())
                                            .font(.system(size: 9, weight: .semibold))
                                            .padding(.horizontal, 5)
                                            .padding(.vertical, 1)
                                            .background(cmd.source == "mcp" ? Color.purple.opacity(0.16) : Color.orange.opacity(0.16))
                                            .foregroundStyle(cmd.source == "mcp" ? Color.purple : Color.orange)
                                            .clipShape(Capsule())
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: 6)
                                        .fill(isSelected ? Color.accentColor.opacity(0.15) : Color.clear)
                                )
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .id(cmd.id)
                            .onHover { hovering in
                                if hovering { onHover(idx) }
                            }
                        }
                    }
                    .padding(6)
                }
                .frame(height: min(CGFloat(commands.count) * 32 + 12, 220))
                .onChange(of: selectedIndex) { _, newIdx in
                    if newIdx >= 0 && newIdx < commands.count {
                        proxy.scrollTo(commands[newIdx].id, anchor: .center)
                    }
                }
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.secondary.opacity(0.28), lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.16), radius: 8, y: 2)
    }
}
