import AppKit
import SwiftUI
import UniformTypeIdentifiers

private struct SettingsWindowChromeConfigurator: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        let view = NSView()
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
        window.toolbar = nil
        window.styleMask.insert(.fullSizeContentView)
        window.isMovableByWindowBackground = true
        window.isOpaque = false
        window.backgroundColor = .clear
    }
}

struct SettingsWindowView: View {
    @ObservedObject var client: AnvilClient
    @State private var hoveredTab: SettingsTab? = nil

    var body: some View {
        ZStack {
            AnvilWindowBackdrop()
            SettingsWindowChromeConfigurator()
                .frame(width: 0, height: 0)

            HStack(spacing: AnvilLayoutMetrics.segmentGap) {
                // Left Liquid Glass navigation segment
                AnvilGlassSegment {
                    VStack(alignment: .leading, spacing: 0) {
                        HStack(spacing: 8) {
                            Image(systemName: "hammer.fill")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(Color.accentColor)
                            Text("Settings")
                                .font(AnvilFont.sessionHeaderTitle)
                                .foregroundStyle(Color(nsColor: .labelColor))
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)

                        Divider().opacity(0.45)

                        ScrollView {
                            VStack(spacing: 3) {
                                ForEach(SettingsTab.allCases) { tab in
                                    let isSelected = client.selectedSettingsTab == tab
                                    let isHovered = hoveredTab == tab
                                    Button {
                                        withAnimation(.easeInOut(duration: 0.14)) {
                                            client.selectedSettingsTab = tab
                                        }
                                    } label: {
                                        HStack(spacing: 9) {
                                            Image(systemName: tab.icon)
                                                .font(.system(size: 13, weight: isSelected ? .semibold : .regular))
                                                .foregroundStyle(isSelected ? Color.accentColor : Color.secondary)
                                                .frame(width: 18)
                                            Text(tab.label)
                                                .font(AnvilFont.bodyUI)
                                                .fontWeight(isSelected ? .semibold : .regular)
                                                .foregroundStyle(isSelected ? Color(nsColor: .labelColor) : Color.secondary)
                                            Spacer()
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 7)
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
                                        hoveredTab = hovering ? tab : (hoveredTab == tab ? nil : hoveredTab)
                                    }
                                }
                            }
                            .padding(8)
                        }
                    }
                }
                .frame(width: 196)

                // Right Liquid Glass detail segment
                AnvilGlassSegment(elevated: true) {
                    Group {
                        switch client.selectedSettingsTab {
                        case .providers:
                            ProvidersSettingsView(client: client)
                        case .models:
                            ModelsSettingsView(client: client)
                        case .mcp:
                            McpSheetView(client: client, startInEditor: false, isEmbedded: true)
                        case .plugins:
                            PluginsSettingsView(client: client)
                        case .skills:
                            SkillsSettingsView(client: client)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .padding(.horizontal, AnvilLayoutMetrics.outerPadding)
            .padding(.bottom, AnvilLayoutMetrics.outerPadding)
            .padding(.top, 38)
        }
        .ignoresSafeArea()
        .frame(minWidth: 880, minHeight: 590)
        .onAppear {
            if client.isConnected {
                client.refreshProviders()
                client.refreshModels()
            }
        }
    }
}

// MARK: - Models & Routing Settings

private struct ModelsSettingsView: View {
    @ObservedObject var client: AnvilClient
    @State private var defaultModelDraft: String = ""
    @State private var planModelDraft: String = ""
    @State private var smolModelDraft: String = ""
    @State private var slowModelDraft: String = ""
    @State private var fallbacksDraft: [String] = []
    @State private var newFallbackSpec: String = ""
    @State private var customProviderId: String = "ollama"
    @State private var customModelId: String = ""
    @State private var customModelName: String = ""
    @State private var customContextWindow: String = "128000"
    @State private var customSupportsThinking: Bool = false
    @State private var noticeText: String? = nil
    @State private var isError: Bool = false

    private var allModelSpecs: [String] {
        var specs = client.discoveredModels.map { $0.id }
        for extra in [client.defaultModel, client.activeModel] where !extra.isEmpty && !specs.contains(extra) {
            specs.insert(extra, at: 0)
        }
        return specs
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Models & Routing")
                            .font(.title3.weight(.semibold))
                        Text("New conversations start on your Default Model. Existing conversations stay sticky to their own model unless you resume with a different one.")
                            .font(.caption)
                            .foregroundStyle(Color.secondary)
                    }
                    Spacer()
                    Button {
                        client.refreshModels()
                    } label: {
                        Label("Refresh Models", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(!client.isConnected)
                }

                Divider()

                // Default & Role routing
                VStack(alignment: .leading, spacing: 12) {
                    Text("Default & Role Models")
                        .font(.headline)

                    modelPickerRow(
                        title: "Default Model (New Chats)",
                        selection: $defaultModelDraft,
                        allowEmpty: false
                    )
                    modelPickerRow(
                        title: "Plan Mode Role (optional)",
                        selection: $planModelDraft,
                        allowEmpty: true
                    )
                    modelPickerRow(
                        title: "Explore / Fast Role (optional)",
                        selection: $smolModelDraft,
                        allowEmpty: true
                    )
                    modelPickerRow(
                        title: "Deep Reasoning Role (optional)",
                        selection: $slowModelDraft,
                        allowEmpty: true
                    )
                }
                .padding(14)
                .anvilGlassCard(cornerRadius: 12)

                // Fallback chain
                VStack(alignment: .leading, spacing: 10) {
                    Text("Automatic Fallback Chain")
                        .font(.headline)
                    Text("If the active model fails or rate-limits before streaming content, Anvil tries these models in order.")
                        .font(.caption)
                        .foregroundStyle(Color.secondary)

                    if fallbacksDraft.isEmpty {
                        Text("No fallback models configured.")
                            .font(.caption)
                            .foregroundStyle(Color.secondary)
                    } else {
                        ForEach(Array(fallbacksDraft.enumerated()), id: \.offset) { idx, spec in
                            HStack {
                                Text("\(idx + 1).")
                                    .font(.caption.monospaced())
                                    .foregroundStyle(Color.secondary)
                                Text(spec)
                                    .font(.callout.monospaced())
                                Spacer()
                                Button {
                                    fallbacksDraft.remove(at: idx)
                                } label: {
                                    Image(systemName: "trash")
                                        .foregroundStyle(Color.red)
                                }
                                .buttonStyle(.borderless)
                            }
                            .padding(.vertical, 2)
                        }
                    }

                    HStack(spacing: 8) {
                        TextField("provider/model-id (e.g. openrouter/anthropic/claude-sonnet-4.5)", text: $newFallbackSpec)
                            .textFieldStyle(.roundedBorder)
                            .font(.caption.monospaced())
                        Button("Add Fallback") {
                            let clean = newFallbackSpec.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !clean.isEmpty && !fallbacksDraft.contains(clean) {
                                fallbacksDraft.append(clean)
                                newFallbackSpec = ""
                            }
                        }
                        .buttonStyle(.bordered)
                        .disabled(newFallbackSpec.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    HStack {
                        Button("Save Model Routing") {
                            saveRouting()
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(!client.isConnected)

                        if let notice = noticeText {
                            Text(notice)
                                .font(.caption)
                                .foregroundStyle(isError ? Color.red : Color.green)
                        }
                    }
                    .padding(.top, 4)
                }
                .padding(14)
                .anvilGlassCard(cornerRadius: 12)

                // Register custom model on any provider
                VStack(alignment: .leading, spacing: 10) {
                    Text("Register Custom Model")
                        .font(.headline)
                    Text("Add newly released cloud models or local Ollama / MLX / vLLM models to any provider.")
                        .font(.caption)
                        .foregroundStyle(Color.secondary)

                    HStack(spacing: 10) {
                        Picker("Provider", selection: $customProviderId) {
                            ForEach(client.providers) { p in
                                Text(p.name).tag(p.providerId)
                            }
                        }
                        .frame(width: 220)

                        TextField("Model ID (e.g. qwen3-coder:32b)", text: $customModelId)
                            .textFieldStyle(.roundedBorder)
                            .font(.callout.monospaced())
                    }

                    HStack(spacing: 10) {
                        TextField("Display Name (optional)", text: $customModelName)
                            .textFieldStyle(.roundedBorder)
                        TextField("Context Window", text: $customContextWindow)
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 120)
                        Toggle("Thinking", isOn: $customSupportsThinking)
                            .toggleStyle(.checkbox)
                        Button("Add Model") {
                            addCustomModel()
                        }
                        .buttonStyle(.bordered)
                        .disabled(customModelId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !client.isConnected)
                    }
                }
                .padding(14)
                .anvilGlassCard(cornerRadius: 12)
            }
            .padding(20)
        }
        .onAppear { syncFromClient() }
    }

    @ViewBuilder
    private func modelPickerRow(title: String, selection: Binding<String>, allowEmpty: Bool) -> some View {
        HStack {
            Text(title)
                .font(.callout)
                .frame(width: 210, alignment: .leading)
            Picker(title, selection: selection) {
                if allowEmpty {
                    Text("Inherit Default").tag("")
                }
                ForEach(allModelSpecs, id: \.self) { spec in
                    Text(spec).tag(spec)
                }
            }
            .labelsHidden()
        }
    }

    private func syncFromClient() {
        defaultModelDraft = client.defaultModel
        planModelDraft = client.modelRoles["plan"] ?? ""
        smolModelDraft = client.modelRoles["smol"] ?? ""
        slowModelDraft = client.modelRoles["slow"] ?? ""
        fallbacksDraft = client.fallbackModels
        if let first = client.providers.first, !client.providers.contains(where: { $0.providerId == customProviderId }) {
            customProviderId = first.providerId
        }
    }

    private func saveRouting() {
        let roles: [String: String] = [
            "default": defaultModelDraft,
            "plan": planModelDraft,
            "smol": smolModelDraft,
            "slow": slowModelDraft,
        ]
        client.saveModelsConfig(
            defaultModel: defaultModelDraft,
            roles: roles,
            fallbacks: fallbacksDraft
        ) { res in
            switch res {
            case .success:
                noticeText = "Saved model routing."
                isError = false
            case .failure(let err):
                noticeText = err.localizedDescription
                isError = true
            }
        }
    }

    private func addCustomModel() {
        let mId = customModelId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !mId.isEmpty else { return }
        let ctx = Int(customContextWindow) ?? 128_000
        let entry: [String: Any] = [
            "name": customModelName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? mId : customModelName.trimmingCharacters(in: .whitespacesAndNewlines),
            "contextWindow": ctx,
            "supportsThinking": customSupportsThinking,
            "supportsTools": true,
        ]
        client.saveProviderConfig(
            providerId: customProviderId,
            customModels: [mId: entry]
        ) { res in
            switch res {
            case .success:
                customModelId = ""
                customModelName = ""
                noticeText = "Registered \(customProviderId)/\(mId)."
                isError = false
            case .failure(let err):
                noticeText = err.localizedDescription
                isError = true
            }
        }
    }
}

// MARK: - Plugins (Extensions) Settings

private struct PluginsSettingsView: View {
    @ObservedObject var client: AnvilClient
    @State private var showCreateSheet: Bool = false
    @State private var newPluginName: String = ""
    @State private var newPluginScope: ConfigScope = .global
    @State private var statusBanner: String? = nil
    @State private var statusIsError: Bool = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Plugins & Extensions")
                        .font(.title3.weight(.semibold))
                    Text("TypeScript/JavaScript plugins in ~/.config/anvil/extensions and .anvil/extensions registering custom tools, commands, providers, agents, and hooks.")
                        .font(.caption)
                        .foregroundStyle(Color.secondary)
                }
                Spacer()
                Button {
                    client.reloadPlugins()
                } label: {
                    Label("Reload", systemImage: "arrow.clockwise")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!client.isConnected)

                Button {
                    importPluginFile()
                } label: {
                    Label("Import…", systemImage: "square.and.arrow.down")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!client.isConnected)

                Button {
                    showCreateSheet = true
                } label: {
                    Label("New Plugin", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!client.isConnected)
            }
            .padding(16)

            Divider()

            if !client.workspaceTrusted && client.plugins.contains(where: { $0.status == "blocked" }) {
                HStack(spacing: 10) {
                    Image(systemName: "shield.lefthalf.filled")
                        .foregroundStyle(Color.orange)
                    Text("Project plugins in .anvil/extensions are blocked because this workspace is not trusted yet.")
                        .font(.caption)
                    Spacer()
                    Button("Trust Workspace") {
                        client.trustCurrentWorkspace()
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
                .padding(10)
                .background(Color.orange.opacity(0.12))
                Divider()
            }

            if let msg = statusBanner {
                HStack {
                    Text(msg)
                        .font(.caption)
                        .foregroundStyle(statusIsError ? Color.red : Color.green)
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                Divider()
            }

            if client.plugins.isEmpty {
                VStack(spacing: 12) {
                    Spacer()
                    Image(systemName: "puzzlepiece.extension")
                        .font(.system(size: 34))
                        .foregroundStyle(Color.secondary.opacity(0.6))
                    Text("No plugins installed yet")
                        .font(.headline)
                    Text("Import an existing .ts/.js plugin or scaffold a starter plugin template.")
                        .font(.caption)
                        .foregroundStyle(Color.secondary)
                    HStack(spacing: 10) {
                        Button("Import Plugin…") { importPluginFile() }
                            .buttonStyle(.bordered)
                        Button("Create Starter Plugin") { showCreateSheet = true }
                            .buttonStyle(.borderedProminent)
                    }
                    Spacer()
                }
                .frame(maxWidth: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 10) {
                        ForEach(client.plugins) { plugin in
                            pluginCard(plugin)
                        }
                    }
                    .padding(16)
                }
            }
        }
        .sheet(isPresented: $showCreateSheet) {
            VStack(alignment: .leading, spacing: 14) {
                Text("Create Starter Plugin")
                    .font(.headline)
                TextField("Plugin name (e.g. git-helper)", text: $newPluginName)
                    .textFieldStyle(.roundedBorder)
                Picker("Scope", selection: $newPluginScope) {
                    ForEach(ConfigScope.allCases) { s in
                        Text(s.label).tag(s)
                    }
                }
                HStack {
                    Spacer()
                    Button("Cancel") { showCreateSheet = false }
                        .buttonStyle(.bordered)
                    Button("Create") {
                        let name = newPluginName.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !name.isEmpty else { return }
                        client.createPlugin(name: name, scope: newPluginScope) { res in
                            switch res {
                            case .success(let path):
                                statusBanner = "Created plugin at \(path)"
                                statusIsError = false
                                newPluginName = ""
                                showCreateSheet = false
                            case .failure(let err):
                                statusBanner = err.localizedDescription
                                statusIsError = true
                            }
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(newPluginName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(18)
            .frame(width: 420)
        }
    }

    @ViewBuilder
    private func pluginCard(_ plugin: PluginInfo) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Circle()
                    .fill(pluginColor(plugin.status))
                    .frame(width: 8, height: 8)
                Text(plugin.name)
                    .font(.callout.weight(.semibold))
                Text(plugin.scope)
                    .font(.caption2)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.secondary.opacity(0.14))
                    .clipShape(Capsule())
                Text(plugin.status.uppercased())
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(pluginColor(plugin.status))
                Spacer()

                if plugin.status != "blocked" {
                    Toggle("", isOn: Binding(
                        get: { plugin.enabled },
                        set: { client.setPluginEnabled(plugin.name, enabled: $0) }
                    ))
                    .labelsHidden()
                    .toggleStyle(.switch)
                    .controlSize(.small)
                }

                Button {
                    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: plugin.filePath)])
                } label: {
                    Image(systemName: "folder")
                }
                .buttonStyle(.borderless)
                .help("Reveal in Finder")

                if plugin.scope != "config" {
                    Button(role: .destructive) {
                        client.deletePlugin(filePath: plugin.filePath)
                    } label: {
                        Image(systemName: "trash")
                            .foregroundStyle(Color.red)
                    }
                    .buttonStyle(.borderless)
                    .help("Delete plugin")
                }
            }

            Text(plugin.filePath)
                .font(.caption2.monospaced())
                .foregroundStyle(Color.secondary)
                .lineLimit(1)
                .truncationMode(.middle)

            if let err = plugin.error, !err.isEmpty {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(plugin.status == "blocked" ? Color.orange : Color.red)
            }

            let badges = pluginBadges(plugin)
            if !badges.isEmpty {
                HStack(spacing: 6) {
                    ForEach(badges, id: \.self) { b in
                        Text(b)
                            .font(.caption2)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.accentColor.opacity(0.12))
                            .foregroundStyle(Color.accentColor)
                            .clipShape(Capsule())
                    }
                }
            }
        }
        .padding(12)
        .anvilGlassCard(cornerRadius: 10)
    }

    private func pluginBadges(_ p: PluginInfo) -> [String] {
        var res: [String] = []
        if !p.tools.isEmpty { res.append("\(p.tools.count) tool(s)") }
        if !p.commands.isEmpty { res.append("\(p.commands.count) command(s)") }
        if !p.providers.isEmpty { res.append("\(p.providers.count) provider(s)") }
        if !p.agents.isEmpty { res.append("\(p.agents.count) agent(s)") }
        if !p.hooks.isEmpty { res.append("\(p.hooks.count) hook(s)") }
        return res
    }

    private func pluginColor(_ status: String) -> Color {
        switch status {
        case "loaded": return Color.green
        case "disabled": return Color.secondary
        case "blocked": return Color.orange
        default: return Color.red
        }
    }

    private func importPluginFile() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Import Plugin"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        client.installPlugin(from: url.path, scope: .global) { res in
            switch res {
            case .success(let dest):
                statusBanner = "Imported plugin to \(dest)"
                statusIsError = false
            case .failure(let err):
                statusBanner = err.localizedDescription
                statusIsError = true
            }
        }
    }
}

// MARK: - Portable Skills (`SKILL.md`) Settings

private struct SkillsSettingsView: View {
    @ObservedObject var client: AnvilClient
    @State private var searchQuery: String = ""
    @State private var editingSkill: SkillItem? = nil
    @State private var showNewSkillSheet: Bool = false
    @State private var statusBanner: String? = nil
    @State private var statusIsError: Bool = false

    private var filteredSkills: [SkillItem] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return client.skills }
        return client.skills.filter { s in
            s.name.lowercased().contains(q)
                || s.slug.lowercased().contains(q)
                || s.description.lowercased().contains(q)
                || s.tags.contains(where: { $0.lowercased().contains(q) })
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Portable Skills (SKILL.md)")
                        .font(.title3.weight(.semibold))
                    Text("Model-agnostic Markdown playbooks that transfer cleanly across Claude, Gemini, OpenAI, Grok, OpenRouter, and local models.")
                        .font(.caption)
                        .foregroundStyle(Color.secondary)
                }
                Spacer()

                Button {
                    importSkillFromFile()
                } label: {
                    Label("Import SKILL.md…", systemImage: "square.and.arrow.down")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!client.isConnected)

                Button {
                    showNewSkillSheet = true
                } label: {
                    Label("New Skill", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!client.isConnected)
            }
            .padding(16)

            Divider()

            if let msg = statusBanner {
                HStack {
                    Text(msg)
                        .font(.caption)
                        .foregroundStyle(statusIsError ? Color.red : Color.green)
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                Divider()
            }

            if !client.skills.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.caption)
                        .foregroundStyle(Color.secondary)
                    TextField("Search skills by name, tag, or description…", text: $searchQuery)
                        .textFieldStyle(.plain)
                        .font(.callout)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                Divider()
            }

            if filteredSkills.isEmpty {
                VStack(spacing: 12) {
                    Spacer()
                    Image(systemName: "wand.and.stars")
                        .font(.system(size: 34))
                        .foregroundStyle(Color.secondary.opacity(0.6))
                    Text(client.skills.isEmpty ? "No skills added yet" : "No matching skills")
                        .font(.headline)
                    Text("Create a portable SKILL.md playbook or import one from Claude, Cursor, or Antigravity — every model can load it automatically via `load_skill` or `@skill:<slug>`.")
                        .font(.caption)
                        .foregroundStyle(Color.secondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 420)
                    HStack(spacing: 10) {
                        Button("Import SKILL.md…") { importSkillFromFile() }
                            .buttonStyle(.bordered)
                        Button("Create Skill") { showNewSkillSheet = true }
                            .buttonStyle(.borderedProminent)
                    }
                    Spacer()
                }
                .padding()
                .frame(maxWidth: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 10) {
                        ForEach(filteredSkills) { skill in
                            skillCard(skill)
                        }
                    }
                    .padding(16)
                }
            }
        }
        .sheet(isPresented: $showNewSkillSheet) {
            SkillEditorSheet(client: client, existing: nil) { msg in
                statusBanner = msg
                statusIsError = false
            }
        }
        .sheet(item: $editingSkill) { skill in
            SkillEditorSheet(client: client, existing: skill) { msg in
                statusBanner = msg
                statusIsError = false
            }
        }
    }

    @ViewBuilder
    private func skillCard(_ skill: SkillItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(skill.name)
                    .font(.callout.weight(.semibold))
                Text("@skill:\(skill.slug)")
                    .font(.caption2.monospaced())
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.accentColor.opacity(0.12))
                    .foregroundStyle(Color.accentColor)
                    .clipShape(Capsule())
                Text(skill.source)
                    .font(.caption2)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.secondary.opacity(0.14))
                    .clipShape(Capsule())
                Spacer()

                Toggle("", isOn: Binding(
                    get: { skill.enabled },
                    set: { client.setSkillEnabled(slug: skill.slug, enabled: $0) }
                ))
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.small)
            }

            Text(skill.description)
                .font(.caption)
                .foregroundStyle(Color.secondary)
                .lineLimit(2)

            HStack(spacing: 8) {
                ForEach(skill.tags, id: \.self) { tag in
                    Text("#\(tag)")
                        .font(.caption2)
                        .foregroundStyle(Color.secondary)
                }
                Spacer()

                Button("Use in Chat") {
                    client.insertIntoComposer("@skill:\(skill.slug)")
                    statusBanner = "Inserted @skill:\(skill.slug) into Composer."
                    statusIsError = false
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)

                Button("Copy Portable MD") {
                    client.exportSkill(slug: skill.slug) { res in
                        switch res {
                        case .success(let md):
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(md, forType: .string)
                            statusBanner = "Copied portable SKILL.md for \(skill.name) to clipboard."
                            statusIsError = false
                        case .failure(let err):
                            statusBanner = err.localizedDescription
                            statusIsError = true
                        }
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)

                Button("Export…") {
                    exportSkillToFile(skill)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)

                Button("Edit") {
                    editingSkill = skill
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)

                Button(role: .destructive) {
                    let scope: ConfigScope = skill.source == "project" ? .project : .global
                    client.deleteSkill(slug: skill.slug, scope: scope)
                } label: {
                    Image(systemName: "trash")
                        .foregroundStyle(Color.red)
                }
                .buttonStyle(.borderless)
            }
        }
        .padding(12)
        .anvilGlassCard(cornerRadius: 10)
    }

    private func importSkillFromFile() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = [.plainText, UTType(filenameExtension: "md") ?? .plainText]
        panel.prompt = "Import SKILL.md"
        guard panel.runModal() == .OK, let url = panel.url,
              let content = try? String(contentsOf: url, encoding: .utf8) else { return }
        let fallback = url.deletingPathExtension().lastPathComponent == "SKILL"
            ? url.deletingLastPathComponent().lastPathComponent
            : url.deletingPathExtension().lastPathComponent
        client.importSkill(markdown: content, fallbackName: fallback, scope: .global) { res in
            switch res {
            case .success:
                statusBanner = "Imported portable skill from \(url.lastPathComponent)."
                statusIsError = false
            case .failure(let err):
                statusBanner = err.localizedDescription
                statusIsError = true
            }
        }
    }

    private func exportSkillToFile(_ skill: SkillItem) {
        client.exportSkill(slug: skill.slug) { res in
            switch res {
            case .success(let md):
                let panel = NSSavePanel()
                panel.nameFieldStringValue = "\(skill.slug)-SKILL.md"
                panel.prompt = "Export"
                if panel.runModal() == .OK, let url = panel.url {
                    do {
                        try md.write(to: url, atomically: true, encoding: .utf8)
                        statusBanner = "Exported \(skill.name) to \(url.lastPathComponent)."
                        statusIsError = false
                    } catch {
                        statusBanner = error.localizedDescription
                        statusIsError = true
                    }
                }
            case .failure(let err):
                statusBanner = err.localizedDescription
                statusIsError = true
            }
        }
    }
}

private struct SkillEditorSheet: View {
    @ObservedObject var client: AnvilClient
    let existing: SkillItem?
    let onSaved: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var name: String = ""
    @State private var descriptionText: String = ""
    @State private var tagsText: String = ""
    @State private var scope: ConfigScope = .global
    @State private var instructions: String = ""
    @State private var errorText: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(existing == nil ? "New Portable Skill" : "Edit Skill: \(existing!.name)")
                .font(.headline)

            HStack(spacing: 10) {
                TextField("Skill Name (e.g. SwiftUI Audit)", text: $name)
                    .textFieldStyle(.roundedBorder)
                Picker("Scope", selection: $scope) {
                    ForEach(ConfigScope.allCases) { s in
                        Text(s.shortLabel).tag(s)
                    }
                }
                .frame(width: 140)
            }

            TextField("Short description (tells any model when to use this skill)", text: $descriptionText)
                .textFieldStyle(.roundedBorder)

            TextField("Tags (comma-separated, e.g. swift, review, security)", text: $tagsText)
                .textFieldStyle(.roundedBorder)

            Text("Instructions (Markdown — works identically on every model)")
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color.secondary)

            TextEditor(text: $instructions)
                .font(.system(.callout, design: .monospaced))
                .padding(6)
                .background(Color(nsColor: .textBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 6))
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(Color.secondary.opacity(0.25), lineWidth: 1)
                )

            if let err = errorText {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(Color.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .buttonStyle(.bordered)
                Button("Save Skill") {
                    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
                    let cleanInstr = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !cleanName.isEmpty, !cleanInstr.isEmpty else {
                        errorText = "Name and Markdown instructions are required."
                        return
                    }
                    let tags = tagsText
                        .split(separator: ",")
                        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .filter { !$0.isEmpty }
                    client.saveSkill(
                        name: cleanName,
                        slug: existing?.slug,
                        description: descriptionText.trimmingCharacters(in: .whitespacesAndNewlines),
                        instructions: cleanInstr,
                        tags: tags,
                        scope: scope
                    ) { res in
                        switch res {
                        case .success:
                            onSaved("Saved portable skill \"\(cleanName)\".")
                            dismiss()
                        case .failure(let err):
                            errorText = err.localizedDescription
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(18)
        .frame(width: 640, height: 520)
        .onAppear {
            if let existing {
                name = existing.name
                descriptionText = existing.description
                tagsText = existing.tags.joined(separator: ", ")
                scope = existing.source == "project" ? .project : .global
                instructions = existing.instructions
            }
        }
    }
}
