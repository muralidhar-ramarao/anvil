import SwiftUI

enum McpSheetTab {
    case list
    case editor
}

struct McpSheetView: View {
    @ObservedObject var client: AnvilClient
    @Environment(\.dismiss) private var dismiss
    private let isEmbedded: Bool

    @State private var mode: McpSheetTab
    @State private var searchQuery: String = ""
    @State private var expandedServers: Set<String> = []
    @State private var inlineTestOutcomes: [String: McpTestOutcome] = [:]
    @State private var inlineTestingServer: String? = nil

    // JSON Config Editor state
    @State private var serverNameHint: String = ""
    @State private var jsonDraft: String = """
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}
"""
    @State private var saveScope: ConfigScope = .global
    @State private var isTestingJson: Bool = false
    @State private var isSavingJson: Bool = false
    @State private var testOutcomes: [McpTestOutcome] = []
    @State private var secretWarnings: [String] = []
    @State private var editorError: String? = nil
    @State private var showTrustConfirmAlert: Bool = false

    init(client: AnvilClient, startInEditor: Bool = false, isEmbedded: Bool = false) {
        self.client = client
        self.isEmbedded = isEmbedded
        self._mode = State(initialValue: startInEditor ? .editor : .list)
    }

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()
            if mode == .list {
                serverListView
            } else {
                jsonEditorView
            }
        }
        .frame(
            minWidth: isEmbedded ? 560 : 780,
            idealWidth: isEmbedded ? nil : 780,
            maxWidth: isEmbedded ? .infinity : 780,
            minHeight: isEmbedded ? 460 : 630,
            idealHeight: isEmbedded ? nil : 630,
            maxHeight: isEmbedded ? .infinity : 630
        )
        .alert("Trust This Workspace?", isPresented: $showTrustConfirmAlert) {
            Button("Cancel", role: .cancel) {}
            Button("Trust & Save") {
                performSaveJson(trustWorkspace: true)
            }
        } message: {
            Text("Saving a Project-scoped .mcp.json requires trusting this workspace so Anvil can launch its MCP servers. Trust \(client.workspacePath) and save now?")
        }
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 12) {
            if mode == .editor {
                Button {
                    mode = .list
                    editorError = nil
                } label: {
                    Label("MCP Servers", systemImage: "chevron.left")
                }
                .buttonStyle(.borderless)
                Text("Add / Edit MCP Server (JSON)")
                    .font(.headline)
            } else {
                Label("MCP Servers & Tools", systemImage: "puzzlepiece")
                    .font(.headline)
            }

            Spacer()

            if mode == .list {
                Button {
                    client.reloadMcp()
                } label: {
                    Label("Reload All", systemImage: "arrow.clockwise")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!client.isConnected)

                Button {
                    startNewServer()
                } label: {
                    Label("Add MCP Server", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!client.isConnected)
            }

            if !isEmbedded {
                Button("Done") {
                    dismiss()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: - Server List (Search, Enable/Disable, Optional Expand/Collapse Tools)

    private var filteredServers: [McpServerSummary] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return client.mcpServers }
        return client.mcpServers.filter { srv in
            if srv.name.lowercased().contains(q) { return true }
            return srv.tools.contains {
                $0.name.lowercased().contains(q) || $0.description.lowercased().contains(q)
            }
        }
    }

    private var serverListView: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(.secondary)
                    TextField("Search MCP servers or tool names…", text: $searchQuery)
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

                Button(expandedServers.count == client.mcpServers.count && !client.mcpServers.isEmpty ? "Collapse All" : "Expand All") {
                    if expandedServers.count == client.mcpServers.count {
                        expandedServers.removeAll()
                    } else {
                        expandedServers = Set(client.mcpServers.map(\.name))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(client.mcpServers.isEmpty)
            }
            .padding(12)

            Divider()

            if filteredServers.isEmpty {
                VStack(spacing: 12) {
                    Spacer()
                    Image(systemName: "network.slash")
                        .font(.system(size: 32))
                        .foregroundStyle(.secondary.opacity(0.6))
                    Text(client.mcpServers.isEmpty ? "No MCP servers configured yet" : "No matching MCP servers or tools")
                        .foregroundStyle(.secondary)
                    if client.mcpServers.isEmpty {
                        Button {
                            startNewServer()
                        } label: {
                            Label("Add Your First MCP Server", systemImage: "plus.circle")
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    Spacer()
                }
            } else {
                ScrollView {
                    LazyVStack(spacing: 10) {
                        ForEach(filteredServers) { srv in
                            serverCard(srv)
                        }
                    }
                    .padding(12)
                }
            }

            Divider()
            HStack {
                Image(systemName: "doc.text").font(.caption).foregroundStyle(.secondary)
                Text("Server & tool toggles sync via \(client.workspaceTrusted ? ".anvil/settings.json (shared with CLI)" : "~/.config/anvil/settings.json (shared with CLI)")")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .background(Color(nsColor: .windowBackgroundColor))
        }
    }

    private func serverCard(_ srv: McpServerSummary) -> some View {
        let isExpanded = expandedServers.contains(srv.name)
        let enabledToolsCount = srv.tools.filter(\.enabled).count
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matchingTools = q.isEmpty
            ? srv.tools
            : srv.tools.filter {
                $0.name.lowercased().contains(q)
                    || $0.description.lowercased().contains(q)
                    || srv.name.lowercased().contains(q)
            }

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Button {
                    if isExpanded { expandedServers.remove(srv.name) }
                    else { expandedServers.insert(srv.name) }
                } label: {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption.bold())
                        .foregroundStyle(.secondary)
                        .frame(width: 16, height: 16)
                }
                .buttonStyle(.plain)
                .help(isExpanded ? "Collapse tools" : "Expand to inspect & toggle tools")

                Circle()
                    .fill(statusColor(srv.status))
                    .frame(width: 9, height: 9)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(srv.name)
                            .font(.callout.bold())
                        Text(srv.source.capitalized)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color.secondary.opacity(0.12))
                            .clipShape(Capsule())
                        Text(srv.status == "connected"
                             ? "\(enabledToolsCount)/\(srv.toolCount) tools • \(srv.resourceCount) res"
                             : srv.status)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    if let err = srv.error, !err.isEmpty {
                        Text(err)
                            .font(.caption2)
                            .foregroundStyle(.red)
                            .lineLimit(2)
                    }
                    if let outcome = inlineTestOutcomes[srv.name] {
                        Text(outcome.ok
                             ? "✓ Test OK (\(outcome.durationMs)ms): \(outcome.tools.count) tools, \(outcome.resourcesCount) resources"
                             : "✗ Test failed (\(outcome.durationMs)ms): \(outcome.error ?? "error")")
                            .font(.caption2)
                            .foregroundStyle(outcome.ok ? .green : .red)
                    }
                }

                Spacer()

                HStack(spacing: 6) {
                    Button {
                        runInlineTest(server: srv.name)
                    } label: {
                        if inlineTestingServer == srv.name {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("Test", systemImage: "bolt")
                                .font(.caption)
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(inlineTestingServer != nil || !client.isConnected)

                    Button {
                        startEditServer(srv)
                    } label: {
                        Image(systemName: "curlybraces")
                    }
                    .buttonStyle(.borderless)
                    .help("Edit JSON config")

                    Button(role: .destructive) {
                        let scope: ConfigScope? = srv.source == "project" ? .project : (srv.source == "global" ? .global : nil)
                        client.deleteMcpServer(srv.name, scope: scope)
                    } label: {
                        Image(systemName: "trash")
                            .foregroundStyle(.red)
                    }
                    .buttonStyle(.borderless)
                    .help("Remove MCP server")

                    Toggle("", isOn: Binding(
                        get: { srv.enabled },
                        set: { client.setMcpServerEnabled(srv.name, enabled: $0) }
                    ))
                    .labelsHidden()
                    .toggleStyle(.switch)
                    .controlSize(.small)
                    .disabled(!client.isConnected)
                    .help("Enable or disable this MCP server")
                }
            }
            .padding(10)

            if isExpanded {
                Divider()
                if matchingTools.isEmpty {
                    Text(srv.status == "connected" ? "No tools exposed by this server." : "Enable and connect this server (or click Test) to inspect its tools.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .padding(10)
                } else {
                    VStack(spacing: 0) {
                        ForEach(matchingTools) { tool in
                            HStack(alignment: .top, spacing: 8) {
                                Toggle("", isOn: Binding(
                                    get: { tool.enabled },
                                    set: { client.setMcpToolEnabled(server: srv.name, tool: tool.name, enabled: $0) }
                                ))
                                .labelsHidden()
                                .toggleStyle(.checkbox)
                                .padding(.top, 2)

                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(tool.name)
                                            .font(.caption.monospaced().bold())
                                            .foregroundStyle(tool.enabled ? .primary : .secondary)
                                        if !tool.parametersSummary.isEmpty {
                                            Text("(\(tool.parametersSummary))")
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        }
                                    }
                                    if !tool.description.isEmpty {
                                        Text(tool.description)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                }
                                Spacer()
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 6)

                            if tool.id != matchingTools.last?.id {
                                Divider().opacity(0.4)
                            }
                        }
                    }
                    .background(Color(nsColor: .textBackgroundColor).opacity(0.45))
                }
            }
        }
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Color.secondary.opacity(0.2), lineWidth: 1)
        )
    }

    // MARK: - JSON Config Editor + Dry-Run Test Panel

    private var jsonEditorView: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    // Presets & Scope row
                    HStack(spacing: 8) {
                        Text("Templates:").font(.caption).foregroundStyle(.secondary)
                        Button("stdio (npx)") {
                            jsonDraft = """
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}
"""
                            testOutcomes = []
                            editorError = nil
                        }
                        .controlSize(.small)

                        Button("Streamable HTTP") {
                            jsonDraft = """
{
  "mcpServers": {
    "remote-api": {
      "transport": "http",
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_API_TOKEN}"
      }
    }
  }
}
"""
                            testOutcomes = []
                            editorError = nil
                        }
                        .controlSize(.small)

                        Button("SSE") {
                            jsonDraft = """
{
  "mcpServers": {
    "sse-server": {
      "transport": "sse",
      "url": "http://127.0.0.1:8080/sse"
    }
  }
}
"""
                            testOutcomes = []
                            editorError = nil
                        }
                        .controlSize(.small)

                        Spacer()
                    }

                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Save Scope").font(.caption).foregroundStyle(.secondary)
                            Picker("Scope", selection: $saveScope) {
                                ForEach(ConfigScope.allCases) { sc in
                                    Text(sc.label).tag(sc)
                                }
                            }
                            .pickerStyle(.segmented)
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            Text("Server Name (optional if in JSON)").font(.caption).foregroundStyle(.secondary)
                            TextField("Auto-detected from mcpServers", text: $serverNameHint)
                                .textFieldStyle(.roundedBorder)
                                .frame(width: 220)
                        }
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text("MCP JSON Config (paste standard Claude/Cursor `mcpServers` or a single server object)")
                            .font(.caption)
                            .foregroundStyle(.secondary)

                        TextEditor(text: $jsonDraft)
                            .font(.system(.callout, design: .monospaced))
                            .frame(minHeight: 200, maxHeight: 260)
                            .padding(6)
                            .background(Color(nsColor: .textBackgroundColor))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.secondary.opacity(0.28), lineWidth: 1))
                    }

                    // Literal secret warning when Project scope is chosen
                    if saveScope == .project && !secretWarnings.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Label("Literal secret(s) detected in Project-scoped .mcp.json", systemImage: "exclamationmark.shield.fill")
                                .font(.caption.bold())
                                .foregroundStyle(.orange)
                            ForEach(secretWarnings, id: \.self) { w in
                                Text("• \(w)")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.orange.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 8))
                    }

                    if let err = editorError {
                        HStack(spacing: 6) {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.red)
                            Text(err).font(.caption).foregroundStyle(.red)
                            Spacer()
                        }
                        .padding(8)
                        .background(Color.red.opacity(0.08))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                    }

                    // Dry-run Test Results (with discovered tools)
                    if !testOutcomes.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Connection Test Results")
                                .font(.headline)

                            ForEach(testOutcomes) { outcome in
                                DisclosureGroup {
                                    if outcome.tools.isEmpty {
                                        Text(outcome.ok ? "Connected, but server exposed 0 tools." : (outcome.error ?? "Connection failed"))
                                            .font(.caption)
                                            .foregroundStyle(outcome.ok ? Color.secondary : Color.red)
                                            .padding(.top, 4)
                                    } else {
                                        VStack(alignment: .leading, spacing: 4) {
                                            ForEach(outcome.tools) { t in
                                                HStack(alignment: .top, spacing: 6) {
                                                    Text(t.name).font(.caption.monospaced().bold())
                                                    if !t.parametersSummary.isEmpty {
                                                        Text("(\(t.parametersSummary))")
                                                            .font(.caption2.monospaced())
                                                            .foregroundStyle(Color.secondary)
                                                    }
                                                    Spacer()
                                                }
                                                if !t.description.isEmpty {
                                                    Text(t.description)
                                                        .font(.caption2)
                                                        .foregroundStyle(Color.secondary)
                                                        .padding(.bottom, 2)
                                                }
                                            }
                                        }
                                        .padding(.top, 4)
                                    }
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: outcome.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                                            .foregroundStyle(outcome.ok ? Color.green : Color.red)
                                        Text(outcome.name).font(.callout.bold())
                                        Text(outcome.ok
                                             ? "— \(outcome.tools.count) tools, \(outcome.resourcesCount) res (\(outcome.durationMs)ms)"
                                             : "— Failed (\(outcome.durationMs)ms)")
                                            .font(.caption)
                                            .foregroundStyle(outcome.ok ? Color.secondary : Color.red)
                                    }
                                }
                                .padding(10)
                                .background(Color(nsColor: .controlBackgroundColor))
                                .clipShape(RoundedRectangle(cornerRadius: 8))
                            }
                        }
                    }
                }
                .padding(16)
            }

            Divider()

            HStack(spacing: 10) {
                Button {
                    performTestJson()
                } label: {
                    if isTestingJson {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.small)
                            Text("Testing…")
                        }
                    } else {
                        Label("Test & Show Tools", systemImage: "bolt.circle")
                    }
                }
                .buttonStyle(.bordered)
                .disabled(isTestingJson || isSavingJson || !client.isConnected)

                Spacer()

                Button {
                    performSaveJson(trustWorkspace: false)
                } label: {
                    if isSavingJson {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("Save & Connect", systemImage: "checkmark.circle.fill")
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(isSavingJson || isTestingJson || !client.isConnected)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
    }

    // MARK: - Actions

    private func statusColor(_ status: String) -> Color {
        switch status {
        case "connected": return .green
        case "error": return .red
        case "connecting": return .orange
        default: return .secondary
        }
    }

    private func startNewServer() {
        serverNameHint = ""
        saveScope = .global
        testOutcomes = []
        secretWarnings = []
        editorError = nil
        mode = .editor
    }

    private func startEditServer(_ srv: McpServerSummary) {
        serverNameHint = srv.name
        jsonDraft = srv.configJson.isEmpty ? "{}" : srv.configJson
        saveScope = srv.source == "project" ? .project : .global
        testOutcomes = []
        secretWarnings = []
        editorError = nil
        mode = .editor
    }

    private func runInlineTest(server: String) {
        inlineTestingServer = server
        client.testMcp(server: server) { result in
            inlineTestingServer = nil
            if case .success(let (outcomes, _)) = result, let first = outcomes.first {
                inlineTestOutcomes[server] = first
            }
        }
    }

    private func performTestJson() {
        isTestingJson = true
        editorError = nil
        testOutcomes = []
        client.testMcp(json: jsonDraft, name: serverNameHint) { result in
            isTestingJson = false
            switch result {
            case .success(let (outcomes, warnings)):
                testOutcomes = outcomes
                secretWarnings = warnings
            case .failure(let err):
                editorError = err.localizedDescription
            }
        }
    }

    private func performSaveJson(trustWorkspace: Bool) {
        isSavingJson = true
        editorError = nil
        client.parseMcpJson(jsonDraft, name: serverNameHint) { parseResult in
            switch parseResult {
            case .failure(let err):
                isSavingJson = false
                editorError = err.localizedDescription
            case .success(let (_, warnings)):
                secretWarnings = warnings
                client.saveMcp(
                    json: jsonDraft,
                    name: serverNameHint,
                    scope: saveScope,
                    trustWorkspace: trustWorkspace
                ) { saveResult in
                    isSavingJson = false
                    switch saveResult {
                    case .success:
                        mode = .list
                    case .failure(let err):
                        if err.localizedDescription.contains("WORKSPACE_UNTRUSTED") {
                            showTrustConfirmAlert = true
                        } else {
                            editorError = err.localizedDescription
                        }
                    }
                }
            }
        }
    }
}
