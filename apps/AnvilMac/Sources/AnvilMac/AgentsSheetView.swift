import SwiftUI

enum AgentsSheetTab {
    case list
    case wizard
}

private enum AgentMcpScope: String, CaseIterable, Identifiable {
    case all
    case selected
    case none

    var id: String { rawValue }
    var label: String {
        switch self {
        case .all: return "All MCP Servers"
        case .selected: return "Selected Servers"
        case .none: return "No MCP Access"
        }
    }
}

struct AgentsSheetView: View {
    @ObservedObject var client: AnvilClient
    @Environment(\.dismiss) private var dismiss

    @State private var mode: AgentsSheetTab
    @State private var searchQuery: String = ""
    @State private var scopeFilter: String = "all" // all | builtin | custom

    // Wizard state
    @State private var wizardStep: Int = 0
    @State private var isEditingExisting: Bool = false
    @State private var agentName: String = ""
    @State private var agentBadge: String = ""
    @State private var agentDescription: String = ""
    @State private var agentScope: ConfigScope = .global
    @State private var agentReadOnly: Bool = false
    @State private var agentModelOverride: String = ""
    @State private var agentEffortOverride: String = "" // "" | off | low | medium | high
    @State private var agentSystemPrompt: String = ""
    @State private var toolActions: [String: ToolPermissionAction] = [:]
    @State private var mcpScope: AgentMcpScope = .all
    @State private var selectedMcpServers: Set<String> = []
    @State private var advancedRules: [AgentPermissionRule] = []
    @State private var showAdvancedRules: Bool = false
    @State private var newRuleTool: String = "bash"
    @State private var newRulePattern: String = ""
    @State private var newRuleAction: ToolPermissionAction = .allow

    @State private var isSaving: Bool = false
    @State private var errorMessage: String? = nil

    init(client: AnvilClient, startInWizard: Bool = false) {
        self.client = client
        self._mode = State(initialValue: startInWizard ? .wizard : .list)
    }

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()
            if mode == .list {
                listView
            } else {
                wizardView
            }
        }
        .frame(width: 740, height: 610)
        .onAppear {
            if toolActions.isEmpty {
                applyToolPreset(.safeDefault)
            }
        }
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 12) {
            if mode == .wizard {
                Button {
                    mode = .list
                    errorMessage = nil
                } label: {
                    Label("Agents", systemImage: "chevron.left")
                }
                .buttonStyle(.borderless)
                Text(isEditingExisting ? "Edit Agent: \(agentName)" : "New Agent Wizard")
                    .font(.headline)
            } else {
                Label("Agents Settings", systemImage: "person.2.badge.gearshape")
                    .font(.headline)
            }

            Spacer()

            if mode == .list {
                Button {
                    startNewAgent()
                } label: {
                    Label("New Agent", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!client.isConnected)
            }

            Button("Done") {
                dismiss()
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: - Agents Settings List

    private var filteredAgents: [AgentDetail] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return client.agentsDetailed.filter { ag in
            if scopeFilter == "builtin" && !ag.isBuiltin { return false }
            if scopeFilter == "custom" && ag.isBuiltin { return false }
            if q.isEmpty { return true }
            return ag.name.lowercased().contains(q)
                || ag.badge.lowercased().contains(q)
                || ag.description.lowercased().contains(q)
        }
    }

    private var listView: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(.secondary)
                    TextField("Search agents by name or description…", text: $searchQuery)
                        .textFieldStyle(.plain)
                    if !searchQuery.isEmpty {
                        Button {
                            searchQuery = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(Color(nsColor: .textBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).stroke(Color.secondary.opacity(0.25), lineWidth: 1))

                Picker("Filter", selection: $scopeFilter) {
                    Text("All").tag("all")
                    Text("Built-in").tag("builtin")
                    Text("Custom").tag("custom")
                }
                .pickerStyle(.segmented)
                .frame(width: 210)
            }
            .padding(12)

            Divider()

            if filteredAgents.isEmpty {
                VStack(spacing: 10) {
                    Spacer()
                    Image(systemName: "person.crop.circle.badge.questionmark")
                        .font(.system(size: 32))
                        .foregroundStyle(.secondary.opacity(0.6))
                    Text("No matching agents")
                        .foregroundStyle(.secondary)
                    Spacer()
                }
            } else {
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(filteredAgents) { ag in
                            agentRow(ag)
                        }
                    }
                    .padding(12)
                }
            }
        }
    }

    private func agentRow(_ ag: AgentDetail) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: ag.readOnly ? "eye.circle.fill" : "hammer.circle.fill")
                .font(.title2)
                .foregroundStyle(ag.enabled ? (ag.readOnly ? .blue : .green) : .secondary)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(ag.badge)
                        .font(.caption.bold())
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.accentColor.opacity(0.14))
                        .clipShape(Capsule())

                    Text(ag.name)
                        .font(.callout.bold())

                    Text(ag.source.capitalized)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.secondary.opacity(0.12))
                        .clipShape(Capsule())

                    if ag.readOnly {
                        Text("Read-Only")
                            .font(.caption2)
                            .foregroundStyle(.blue)
                    }
                    if let model = ag.model, !model.isEmpty {
                        Text(model)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }

                Text(ag.description)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)

                HStack(spacing: 10) {
                    if let mcps = ag.allowedMcpServers {
                        Text(mcps.isEmpty ? "MCP: None" : "MCP: \(mcps.joined(separator: ", "))")
                            .font(.caption2)
                            .foregroundStyle(.purple)
                    } else {
                        Text("MCP: All")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    if !ag.deniedTools.isEmpty {
                        Text("Denied: \(ag.deniedTools.joined(separator: ", "))")
                            .font(.caption2)
                            .foregroundStyle(.orange)
                            .lineLimit(1)
                    }
                }
            }

            Spacer()

            HStack(spacing: 6) {
                Button {
                    startDuplicate(ag)
                } label: {
                    Image(systemName: "doc.on.doc")
                }
                .buttonStyle(.borderless)
                .help("Duplicate into a new custom agent")

                if !ag.isBuiltin {
                    Button {
                        startEdit(ag)
                    } label: {
                        Image(systemName: "pencil")
                    }
                    .buttonStyle(.borderless)
                    .help("Edit custom agent")

                    Button(role: .destructive) {
                        client.deleteAgent(ag.name)
                    } label: {
                        Image(systemName: "trash")
                            .foregroundStyle(.red)
                    }
                    .buttonStyle(.borderless)
                    .help("Delete custom agent")
                }

                Toggle("", isOn: Binding(
                    get: { ag.enabled },
                    set: { client.setAgentEnabled(ag.name, enabled: $0) }
                ))
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.small)
                .disabled(ag.name == "default" || !client.isConnected)
                .help(ag.name == "default" ? "Default ReAct agent cannot be disabled" : "Enable or disable this agent")
            }
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Color.secondary.opacity(0.18), lineWidth: 1)
        )
    }

    // MARK: - 4-Step Creation / Edit Wizard

    private let stepTitles = ["1. Identity", "2. System Prompt", "3. Tools & MCP", "4. Review"]

    private var wizardView: some View {
        VStack(spacing: 0) {
            // Step indicator bar
            HStack(spacing: 8) {
                ForEach(0..<stepTitles.count, id: \.self) { idx in
                    Button {
                        if idx <= wizardStep || canProceedFromStep(wizardStep) {
                            wizardStep = idx
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: idx < wizardStep ? "checkmark.circle.fill" : (idx == wizardStep ? "circle.inset.filled" : "circle"))
                                .foregroundStyle(idx <= wizardStep ? Color.accentColor : Color.secondary)
                            Text(stepTitles[idx])
                                .font(.caption.weight(idx == wizardStep ? .semibold : .regular))
                                .foregroundStyle(idx == wizardStep ? .primary : .secondary)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(idx == wizardStep ? Color.accentColor.opacity(0.12) : Color.clear)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    if idx < stepTitles.count - 1 {
                        Spacer()
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(Color(nsColor: .windowBackgroundColor))

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    switch wizardStep {
                    case 0: stepIdentityView
                    case 1: stepSystemPromptView
                    case 2: stepPermissionsView
                    default: stepReviewView
                    }
                }
                .padding(16)
            }

            if let err = errorMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
                    Text(err).font(.caption).foregroundStyle(.red)
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
                .background(Color.red.opacity(0.08))
            }

            Divider()

            HStack {
                if wizardStep > 0 {
                    Button("Back") {
                        wizardStep -= 1
                        errorMessage = nil
                    }
                    .buttonStyle(.bordered)
                }

                Spacer()

                if wizardStep < 3 {
                    Button("Next") {
                        if canProceedFromStep(wizardStep) {
                            wizardStep += 1
                            errorMessage = nil
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!canProceedFromStep(wizardStep))
                } else {
                    Button {
                        performSaveAgent()
                    } label: {
                        if isSaving {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("Save Agent", systemImage: "checkmark.circle.fill")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(isSaving || !canProceedFromStep(0))
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
    }

    private var stepIdentityView: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Agent Identity & Scope")
                .font(.title3.bold())

            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Name (lowercase slug)").font(.caption).foregroundStyle(.secondary)
                    TextField("e.g. reviewer, security-auditor", text: $agentName)
                        .textFieldStyle(.roundedBorder)
                        .disabled(isEditingExisting)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Badge (short label)").font(.caption).foregroundStyle(.secondary)
                    TextField("e.g. REVIEW", text: $agentBadge)
                        .textFieldStyle(.roundedBorder)
                        .frame(width: 160)
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Description").font(.caption).foregroundStyle(.secondary)
                TextField("What does this agent specialize in?", text: $agentDescription)
                    .textFieldStyle(.roundedBorder)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Save Scope").font(.caption).foregroundStyle(.secondary)
                Picker("Scope", selection: $agentScope) {
                    ForEach(ConfigScope.allCases) { sc in
                        Text(sc.label).tag(sc)
                    }
                }
                .pickerStyle(.segmented)
            }

            Toggle("Read-Only Agent (automatically denies file write/edit tools)", isOn: Binding(
                get: { agentReadOnly },
                set: { newVal in
                    agentReadOnly = newVal
                    if newVal {
                        applyToolPreset(.readOnly)
                    }
                }
            ))

            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Model Override (optional)").font(.caption).foregroundStyle(.secondary)
                    Picker("Model", selection: $agentModelOverride) {
                        Text("Use active model").tag("")
                        ForEach(client.discoveredModels.prefix(30)) { m in
                            Text(m.id).tag(m.id)
                        }
                    }
                    .labelsHidden()
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Effort Override (optional)").font(.caption).foregroundStyle(.secondary)
                    Picker("Effort", selection: $agentEffortOverride) {
                        Text("Use active effort").tag("")
                        ForEach(EffortLevel.allCases) { e in
                            Text(e.label).tag(e.rawValue)
                        }
                    }
                    .labelsHidden()
                    .frame(width: 170)
                }
            }
        }
    }

    private var stepSystemPromptView: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("System Prompt")
                    .font(.title3.bold())
                Spacer()
                Text("Starter Templates:").font(.caption).foregroundStyle(.secondary)
                Button("Reviewer") {
                    agentSystemPrompt = "You are a strict senior code reviewer. Inspect diffs and files carefully, flagging correctness bugs, race conditions, security vulnerabilities, and missing tests with exact file paths and line numbers."
                }
                .controlSize(.small)
                Button("Tester") {
                    agentSystemPrompt = "You are a thorough QA & test engineer. Design comprehensive unit and integration tests covering happy paths, edge cases, and regressions, then run the test suite and report exact results."
                }
                .controlSize(.small)
                Button("Docs") {
                    agentSystemPrompt = "You are a technical documentation writer. Produce clear, accurate, concise documentation, READMEs, and code comments grounded strictly in the actual codebase."
                }
                .controlSize(.small)
            }

            TextEditor(text: $agentSystemPrompt)
                .font(.system(.body, design: .monospaced))
                .frame(minHeight: 320)
                .padding(6)
                .background(Color(nsColor: .textBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.secondary.opacity(0.25), lineWidth: 1))
        }
    }

    private enum ToolPreset { case safeDefault, readOnly, fullAllow }

    private var stepPermissionsView: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Built-in Tool Permissions")
                    .font(.title3.bold())
                Spacer()
                Button("Safe Default") { applyToolPreset(.safeDefault) }.controlSize(.small)
                Button("Read-Only") { applyToolPreset(.readOnly) }.controlSize(.small)
                Button("Full Allow") { applyToolPreset(.fullAllow) }.controlSize(.small)
            }

            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 8) {
                ForEach(client.builtinTools, id: \.self) { toolName in
                    HStack {
                        Text(toolName)
                            .font(.caption.monospaced())
                        Spacer()
                        Picker("", selection: Binding(
                            get: { toolActions[toolName] ?? .ask },
                            set: { toolActions[toolName] = $0 }
                        )) {
                            Text("Allow").tag(ToolPermissionAction.allow)
                            Text("Ask").tag(ToolPermissionAction.ask)
                            Text("Deny").tag(ToolPermissionAction.deny)
                        }
                        .labelsHidden()
                        .pickerStyle(.segmented)
                        .frame(width: 150)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Color(nsColor: .controlBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 8) {
                Text("MCP Server Access")
                    .font(.headline)

                Picker("MCP Access", selection: $mcpScope) {
                    ForEach(AgentMcpScope.allCases) { sc in
                        Text(sc.label).tag(sc)
                    }
                }
                .pickerStyle(.segmented)

                if mcpScope == .selected {
                    if client.mcpServers.isEmpty {
                        Text("No MCP servers configured yet. You can add them in Manage MCP Servers.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(client.mcpServers) { srv in
                                Toggle(isOn: Binding(
                                    get: { selectedMcpServers.contains(srv.name) },
                                    set: { isOn in
                                        if isOn { selectedMcpServers.insert(srv.name) }
                                        else { selectedMcpServers.remove(srv.name) }
                                    }
                                )) {
                                    HStack {
                                        Text(srv.name).font(.callout)
                                        Text("(\(srv.toolCount) tools)").font(.caption2).foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                        .padding(8)
                        .background(Color(nsColor: .controlBackgroundColor))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }
                }
            }

            Divider()

            DisclosureGroup("Advanced Pattern Rules (optional)", isExpanded: $showAdvancedRules) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Add fine-grained glob rules evaluated top-to-bottom (e.g., bash + \"npm test*\" → Allow).")
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    HStack(spacing: 6) {
                        Picker("Tool", selection: $newRuleTool) {
                            ForEach(client.builtinTools, id: \.self) { t in
                                Text(t).tag(t)
                            }
                            Text("mcp__*").tag("mcp__*")
                        }
                        .labelsHidden()
                        .frame(width: 115)

                        TextField("Pattern (e.g. npm test*)", text: $newRulePattern)
                            .textFieldStyle(.roundedBorder)

                        Picker("Action", selection: $newRuleAction) {
                            ForEach(ToolPermissionAction.allCases) { a in
                                Text(a.label).tag(a)
                            }
                        }
                        .labelsHidden()
                        .frame(width: 85)

                        Button("Add") {
                            let rule = AgentPermissionRule(
                                tool: newRuleTool,
                                pattern: newRulePattern.trimmingCharacters(in: .whitespacesAndNewlines),
                                action: newRuleAction
                            )
                            advancedRules.append(rule)
                            newRulePattern = ""
                        }
                        .buttonStyle(.bordered)
                    }

                    ForEach(advancedRules) { rule in
                        HStack {
                            Text(rule.tool).font(.caption.monospaced().bold())
                            if !rule.pattern.isEmpty {
                                Text(rule.pattern).font(.caption.monospaced()).foregroundStyle(.secondary)
                            }
                            Spacer()
                            Text(rule.action.label)
                                .font(.caption2.bold())
                                .foregroundStyle(rule.action == .deny ? .red : (rule.action == .allow ? .green : .orange))
                            Button {
                                advancedRules.removeAll { $0.id == rule.id }
                            } label: {
                                Image(systemName: "trash").font(.caption)
                            }
                            .buttonStyle(.borderless)
                        }
                        .padding(6)
                        .background(Color(nsColor: .controlBackgroundColor))
                        .clipShape(RoundedRectangle(cornerRadius: 5))
                    }
                }
                .padding(.top, 6)
            }
        }
    }

    private var stepReviewView: some View {
        let targetPath = agentScope == .project
            ? "\(client.workspacePath)/.anvil/agents/\(normalizedName).md"
            : "~/.config/anvil/agents/\(normalizedName).md"

        return VStack(alignment: .leading, spacing: 12) {
            Text("Review & Save Agent")
                .font(.title3.bold())

            VStack(alignment: .leading, spacing: 6) {
                reviewRow("File", targetPath)
                reviewRow("Name / Badge", "\(normalizedName) (\(effectiveBadge))")
                reviewRow("Description", agentDescription.isEmpty ? "Custom agent \(normalizedName)" : agentDescription)
                reviewRow("Read-Only", agentReadOnly ? "Yes" : "No")
                if !agentModelOverride.isEmpty { reviewRow("Model", agentModelOverride) }
                if !agentEffortOverride.isEmpty { reviewRow("Effort", agentEffortOverride) }
                reviewRow("MCP Access", mcpScopeSummary)
                reviewRow("Denied Tools", deniedToolsList.isEmpty ? "None" : deniedToolsList.joined(separator: ", "))
            }
            .padding(12)
            .background(Color(nsColor: .controlBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 8))

            Text("System Prompt Preview")
                .font(.caption.bold())
                .foregroundStyle(.secondary)
            ScrollView {
                Text(agentSystemPrompt.isEmpty ? "(Empty system prompt)" : agentSystemPrompt)
                    .font(.caption.monospaced())
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(height: 150)
            .padding(8)
            .background(Color(nsColor: .textBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.secondary.opacity(0.2), lineWidth: 1))
        }
    }

    private func reviewRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .top) {
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(width: 110, alignment: .leading)
            Text(value)
                .font(.caption.monospaced())
                .textSelection(.enabled)
            Spacer()
        }
    }

    // MARK: - Helpers

    private var normalizedName: String {
        agentName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var effectiveBadge: String {
        let trimmed = agentBadge.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? normalizedName.uppercased() : trimmed
    }

    private var deniedToolsList: [String] {
        toolActions.filter { $0.value == .deny }.map(\.key).sorted()
    }

    private var mcpScopeSummary: String {
        switch mcpScope {
        case .all: return "All configured MCP servers"
        case .none: return "No MCP servers"
        case .selected:
            return selectedMcpServers.isEmpty
                ? "None selected"
                : selectedMcpServers.sorted().joined(separator: ", ")
        }
    }

    private func canProceedFromStep(_ step: Int) -> Bool {
        if step == 0 {
            let n = normalizedName
            guard !n.isEmpty else { return false }
            let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789_-")
            return n.unicodeScalars.allSatisfy { allowed.contains($0) }
                && (isEditingExisting || !["default", "build", "plan", "explore"].contains(n))
        }
        return true
    }

    private func applyToolPreset(_ preset: ToolPreset) {
        let readTools: Set<String> = ["read", "glob", "grep", "ls", "todo_read", "todo_write"]
        let writeTools: Set<String> = ["write", "edit", "hash_edit"]
        for t in client.builtinTools {
            switch preset {
            case .safeDefault:
                toolActions[t] = readTools.contains(t) ? .allow : .ask
            case .readOnly:
                if readTools.contains(t) { toolActions[t] = .allow }
                else if writeTools.contains(t) || t == "bash" { toolActions[t] = .deny }
                else { toolActions[t] = .ask }
            case .fullAllow:
                toolActions[t] = .allow
            }
        }
    }

    private func startNewAgent() {
        isEditingExisting = false
        wizardStep = 0
        agentName = ""
        agentBadge = ""
        agentDescription = ""
        agentScope = .global
        agentReadOnly = false
        agentModelOverride = ""
        agentEffortOverride = ""
        agentSystemPrompt = ""
        applyToolPreset(.safeDefault)
        mcpScope = .all
        selectedMcpServers = []
        advancedRules = []
        errorMessage = nil
        mode = .wizard
    }

    private func startEdit(_ ag: AgentDetail) {
        populateWizard(from: ag, editing: true)
    }

    private func startDuplicate(_ ag: AgentDetail) {
        populateWizard(from: ag, editing: false)
        agentName = "\(ag.name)-custom"
        agentBadge = "\(ag.badge)2"
        agentScope = .global
    }

    private func populateWizard(from ag: AgentDetail, editing: Bool) {
        isEditingExisting = editing
        wizardStep = 0
        agentName = ag.name
        agentBadge = ag.badge
        agentDescription = ag.description
        agentScope = (ag.source == "project") ? .project : .global
        agentReadOnly = ag.readOnly
        agentModelOverride = ag.model ?? ""
        agentEffortOverride = ag.effort?.rawValue ?? ""
        agentSystemPrompt = ag.systemPrompt
        applyToolPreset(.safeDefault)

        for d in ag.deniedTools {
            toolActions[d] = .deny
        }
        var extraRules: [AgentPermissionRule] = []
        for r in ag.permissions {
            if r.pattern.isEmpty && client.builtinTools.contains(r.tool) {
                toolActions[r.tool] = r.action
            } else {
                extraRules.append(r)
            }
        }
        advancedRules = extraRules

        if let mcps = ag.allowedMcpServers {
            if mcps.isEmpty {
                mcpScope = .none
                selectedMcpServers = []
            } else {
                mcpScope = .selected
                selectedMcpServers = Set(mcps)
            }
        } else {
            mcpScope = .all
            selectedMcpServers = []
        }
        errorMessage = nil
        mode = .wizard
    }

    private func performSaveAgent() {
        isSaving = true
        errorMessage = nil

        var rulesPayload: [[String: Any]] = []
        // Advanced pattern rules come first (top-to-bottom precedence)
        for r in advancedRules {
            var dict: [String: Any] = ["tool": r.tool, "action": r.action.rawValue]
            if !r.pattern.isEmpty { dict["pattern"] = r.pattern }
            rulesPayload.append(dict)
        }
        // Per-tool explicit allow/deny rules
        for t in client.builtinTools {
            let act = toolActions[t] ?? .ask
            if act == .allow || act == .deny {
                rulesPayload.append(["tool": t, "action": act.rawValue])
            }
        }

        var profile: [String: Any] = [
            "name": normalizedName,
            "badge": effectiveBadge,
            "description": agentDescription.trimmingCharacters(in: .whitespacesAndNewlines),
            "systemPrompt": agentSystemPrompt,
            "readOnly": agentReadOnly,
            "enabled": true,
            "deniedTools": deniedToolsList,
            "permissions": rulesPayload,
        ]
        if !agentModelOverride.isEmpty {
            profile["model"] = agentModelOverride
        }
        if !agentEffortOverride.isEmpty {
            profile["effort"] = agentEffortOverride
        }
        switch mcpScope {
        case .all:
            break // omit = all servers allowed
        case .none:
            profile["allowedMcpServers"] = [] as [String]
        case .selected:
            profile["allowedMcpServers"] = Array(selectedMcpServers).sorted()
        }

        client.saveAgent(profile: profile, scope: agentScope) { result in
            isSaving = false
            switch result {
            case .success:
                mode = .list
            case .failure(let err):
                errorMessage = err.localizedDescription
            }
        }
    }
}
