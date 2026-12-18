import AppKit
import SwiftUI

struct ProvidersSettingsView: View {
    @ObservedObject var client: AnvilClient
    @State private var activeProviderId: String? = nil
    @State private var showAddCustomSheet: Bool = false

    private var cloudProviders: [ProviderAuthInfo] {
        client.providers.filter { !$0.isLocal }
    }

    private var localProviders: [ProviderAuthInfo] {
        client.providers.filter { $0.isLocal }
    }

    var body: some View {
        Group {
            if let pid = activeProviderId,
               let prov = client.providers.first(where: { $0.providerId == pid }) {
                ProviderDetailCompactView(
                    client: client,
                    provider: prov,
                    onBack: { activeProviderId = nil }
                )
            } else {
                providersListView
            }
        }
        .sheet(isPresented: $showAddCustomSheet) {
            AddCustomProviderSheet(client: client) { createdId in
                activeProviderId = createdId
            }
        }
    }

    // MARK: - Compact Grouped Providers List (Apple Settings Style)

    private var providersListView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(alignment: .center) {
                    Text("Providers")
                        .font(.title3.weight(.semibold))
                    Spacer()
                    Button {
                        showAddCustomSheet = true
                    } label: {
                        Label("Custom", systemImage: "plus")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }

                // Cloud providers card
                if !cloudProviders.isEmpty {
                    groupedCard {
                        ForEach(Array(cloudProviders.enumerated()), id: \.element.id) { idx, prov in
                            providerRow(prov)
                            if idx < cloudProviders.count - 1 {
                                Divider()
                                    .padding(.leading, 56)
                            }
                        }
                    }
                }

                // Local providers card
                if !localProviders.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Local Models")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.secondary)

                        groupedCard {
                            ForEach(Array(localProviders.enumerated()), id: \.element.id) { idx, prov in
                                providerRow(prov)
                                if idx < localProviders.count - 1 {
                                    Divider()
                                        .padding(.leading, 56)
                                }
                            }
                        }
                    }
                }

                // Subtle encrypted vault footer
                HStack(spacing: 6) {
                    Image(systemName: client.authStorageEncrypted ? "lock.shield.fill" : "lock.doc")
                        .font(.caption2)
                        .foregroundStyle(client.authStorageEncrypted ? Color.green : Color.orange)
                    Text(client.authStorageLabel)
                        .font(.caption2)
                        .foregroundStyle(Color.secondary)
                }
                .padding(.top, 2)
            }
            .padding(22)
        }
    }

    @ViewBuilder
    private func providerRow(_ prov: ProviderAuthInfo) -> some View {
        HStack(spacing: 12) {
            ProviderBrandBadge(providerId: prov.providerId, size: 32)

            VStack(alignment: .leading, spacing: 1) {
                Text(prov.name)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Color.primary)
                Text(providerVendorSubtitle(prov))
                    .font(.caption)
                    .foregroundStyle(Color.secondary)
            }

            Spacer()

            if prov.connected || prov.isLocal {
                if prov.connected && !prov.isLocal {
                    Circle()
                        .fill(Color.green)
                        .frame(width: 7, height: 7)
                }
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.secondary.opacity(0.65))
            } else {
                Button("Sign In") {
                    activeProviderId = prov.providerId
                }
                .buttonStyle(.bordered)
                .controlSize(.regular)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .contentShape(Rectangle())
        .onTapGesture {
            activeProviderId = prov.providerId
        }
    }

    @ViewBuilder
    private func groupedCard<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(spacing: 0) {
            content()
        }
        .background(Color(nsColor: .controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(Color.secondary.opacity(0.14), lineWidth: 1)
        )
    }
}

// MARK: - Compact Provider Detail Drill-Down

private struct ProviderDetailCompactView: View {
    @ObservedObject var client: AnvilClient
    let provider: ProviderAuthInfo
    let onBack: () -> Void

    @State private var selectedModel: String = ""
    @State private var apiKeyInput: String = ""
    @State private var showKeySheet: Bool = false
    @State private var showAdvanced: Bool = false
    @State private var baseUrlDraft: String = ""
    @State private var oauthClientIdDraft: String = ""
    @State private var oauthClientSecretDraft: String = ""
    @State private var activeFlow: ProviderAuthFlowStart? = nil
    @State private var isWorking: Bool = false
    @State private var statusBanner: String? = nil
    @State private var statusIsError: Bool = false

    private var providerDiscoveredModels: [DiscoveredModel] {
        client.discoveredModels.filter { $0.provider == provider.providerId }
    }

    private var providerModels: [String] {
        var list = providerDiscoveredModels.map { $0.modelId }
        if let def = provider.defaultModel, !def.isEmpty, !list.contains(def) {
            list.insert(def, at: 0)
        }
        if !selectedModel.isEmpty && !list.contains(selectedModel) {
            list.insert(selectedModel, at: 0)
        }
        return list
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // Top Back Header
                HStack(spacing: 10) {
                    Button {
                        onBack()
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.callout.weight(.semibold))
                            .frame(width: 28, height: 26)
                    }
                    .buttonStyle(.bordered)
                    .clipShape(Capsule())
                    .help("Back to Providers")

                    Text(provider.name)
                        .font(.title3.weight(.semibold))
                    Spacer()
                }
                .padding(.bottom, 4)

                // Card 1: Identity
                compactCard {
                    HStack(spacing: 12) {
                        ProviderBrandBadge(providerId: provider.providerId, size: 34)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(provider.name)
                                .font(.body.weight(.semibold))
                            Text(providerVendorSubtitle(provider))
                                .font(.caption)
                                .foregroundStyle(Color.secondary)
                        }
                        Spacer()
                        if provider.connected && !provider.isLocal {
                            Label("Connected", systemImage: "checkmark.circle.fill")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(Color.green)
                        } else if provider.isLocal {
                            Text("Local")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(Color.blue)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 11)
                }

                // Card 2: Model Picker Row
                compactCard {
                    HStack {
                        Text("Model")
                            .font(.body)
                        Spacer()
                        if providerModels.isEmpty {
                            Text(provider.defaultModel ?? "Auto")
                                .font(.callout)
                                .foregroundStyle(Color.secondary)
                        } else {
                            Picker("Model", selection: $selectedModel) {
                                ForEach(providerModels, id: \.self) { m in
                                    Text(m).tag(m)
                                }
                            }
                            .labelsHidden()
                            .fixedSize()
                            .onChange(of: selectedModel) { _, newModel in
                                guard !newModel.isEmpty, newModel != provider.defaultModel else { return }
                                client.saveProviderConfig(
                                    providerId: provider.providerId,
                                    defaultModel: newModel
                                )
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                }

                // Card 3: Account / Sign-In Row
                if !provider.isLocal {
                    compactCard {
                        VStack(alignment: .leading, spacing: 0) {
                            HStack(spacing: 10) {
                                Text("Account")
                                    .font(.body)
                                Spacer()

                                if provider.connected {
                                    Text(accountDisplayText)
                                        .font(.callout)
                                        .foregroundStyle(Color.secondary)
                                        .lineLimit(1)

                                    Menu {
                                        Button("Test Connection") { runTest() }
                                        Button("Open in Safari") { launchSafariAuth() }
                                        Button("Enter API Key…") { showKeySheet = true }
                                        if let urlStr = provider.consoleUrl, let url = URL(string: urlStr) {
                                            Button {
                                                NSWorkspace.shared.open(url)
                                            } label: {
                                                Label("Get / Upgrade Paid API Key…", systemImage: "key.fill")
                                            }
                                        }
                                        if provider.authMethod != "env" {
                                            Divider()
                                            Button("Sign Out", role: .destructive) { runLogout() }
                                        }
                                    } label: {
                                        Image(systemName: "ellipsis")
                                            .font(.callout.weight(.semibold))
                                            .foregroundStyle(Color.secondary)
                                            .frame(width: 24, height: 24)
                                            .contentShape(Rectangle())
                                    }
                                    .menuStyle(.borderlessButton)
                                    .menuIndicator(.hidden)
                                    .fixedSize()

                                    if let urlStr = provider.consoleUrl, let url = URL(string: urlStr) {
                                        let hasLockedModels = providerDiscoveredModels.contains(where: \.tierLocked)
                                        Button {
                                            NSWorkspace.shared.open(url)
                                        } label: {
                                            Image(systemName: "key.fill")
                                                .font(.caption)
                                                .foregroundStyle(hasLockedModels ? Color.orange : Color.secondary)
                                                .padding(6)
                                                .background(hasLockedModels ? Color.orange.opacity(0.14) : Color.secondary.opacity(0.08))
                                                .clipShape(RoundedRectangle(cornerRadius: 6))
                                        }
                                        .buttonStyle(.plain)
                                        .help("Get or Upgrade Paid API Key for \(provider.name)")
                                    }
                                } else {
                                    if let urlStr = provider.consoleUrl, let url = URL(string: urlStr) {
                                        Button {
                                            NSWorkspace.shared.open(url)
                                        } label: {
                                            Image(systemName: "key.fill")
                                                .font(.caption)
                                                .foregroundStyle(Color.secondary)
                                                .padding(6)
                                                .background(Color.secondary.opacity(0.08))
                                                .clipShape(RoundedRectangle(cornerRadius: 6))
                                        }
                                        .buttonStyle(.plain)
                                        .help("Get Paid API Key for \(provider.name)")
                                    }
                                    Button("API Key…") {
                                        showKeySheet = true
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)

                                    Button {
                                        launchSafariAuth()
                                    } label: {
                                        Label("Sign In", systemImage: "safari")
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.small)
                                    .disabled(isWorking || !client.isConnected)
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)

                            // Inline waiting bar when Safari OAuth/Device/Guided flow is active
                            if let flow = activeFlow, flow.providerId == provider.providerId {
                                Divider()
                                VStack(alignment: .leading, spacing: 8) {
                                    HStack(spacing: 8) {
                                        if flow.mode != "guided_api_key" {
                                            ProgressView().controlSize(.small)
                                        }
                                        Text(flow.message)
                                            .font(.caption)
                                            .foregroundStyle(Color.secondary)
                                        Spacer()
                                        if flow.mode != "guided_api_key" {
                                            Button("Cancel") {
                                                client.cancelProviderAuth(flowId: flow.flowId)
                                                activeFlow = nil
                                            }
                                            .buttonStyle(.borderless)
                                            .font(.caption)
                                        }
                                    }

                                    if let code = flow.userCode {
                                        HStack(spacing: 8) {
                                            Text("Code: \(code)")
                                                .font(.caption.monospaced().weight(.bold))
                                            Button("Copy") {
                                                NSPasteboard.general.clearContents()
                                                NSPasteboard.general.setString(code, forType: .string)
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.mini)
                                        }
                                    }

                                    if flow.mode == "guided_api_key" {
                                        HStack(spacing: 8) {
                                            SecureField("Paste API key from Safari…", text: $apiKeyInput)
                                                .textFieldStyle(.roundedBorder)
                                                .font(.caption.monospaced())
                                                .onSubmit { saveKey() }
                                            Button("Connect") { saveKey() }
                                                .buttonStyle(.borderedProminent)
                                                .controlSize(.small)
                                                .disabled(apiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isWorking)
                                        }
                                    }
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                            }
                        }
                    }
                }

                // Inline status toast if any
                if let banner = statusBanner {
                    HStack(spacing: 6) {
                        Image(systemName: statusIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(statusIsError ? Color.red : Color.green)
                        Text(banner)
                            .font(.caption)
                            .foregroundStyle(statusIsError ? Color.red : Color.secondary)
                    }
                    .padding(.horizontal, 4)
                }

                // Card 4: Collapsible Advanced Endpoint / OAuth
                compactCard {
                    DisclosureGroup("Advanced", isExpanded: $showAdvanced) {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text("Base URL")
                                    .font(.caption)
                                    .foregroundStyle(Color.secondary)
                                    .frame(width: 90, alignment: .leading)
                                TextField("https://...", text: $baseUrlDraft)
                                    .textFieldStyle(.roundedBorder)
                                    .font(.caption.monospaced())
                            }

                            if provider.providerId == "gemini" || provider.providerId == "github-models" {
                                HStack {
                                    Text("OAuth Client ID")
                                        .font(.caption)
                                        .foregroundStyle(Color.secondary)
                                        .frame(width: 90, alignment: .leading)
                                    TextField("Optional Desktop OAuth Client ID", text: $oauthClientIdDraft)
                                        .textFieldStyle(.roundedBorder)
                                        .font(.caption.monospaced())
                                }
                                if provider.providerId == "gemini" {
                                    HStack {
                                        Text("Client Secret")
                                            .font(.caption)
                                            .foregroundStyle(Color.secondary)
                                            .frame(width: 90, alignment: .leading)
                                        SecureField("Optional", text: $oauthClientSecretDraft)
                                            .textFieldStyle(.roundedBorder)
                                            .font(.caption.monospaced())
                                    }
                                }
                            }

                            HStack {
                                Button("Save Endpoint") {
                                    client.saveProviderConfig(
                                        providerId: provider.providerId,
                                        baseUrl: baseUrlDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                                    ) { res in
                                        switch res {
                                        case .success:
                                            statusBanner = "Endpoint saved."
                                            statusIsError = false
                                        case .failure(let err):
                                            statusBanner = err.localizedDescription
                                            statusIsError = true
                                        }
                                    }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)

                                Button("Test Connection") { runTest() }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .disabled(isWorking)

                                Spacer()

                                if !provider.isBuiltin {
                                    Button("Delete Provider", role: .destructive) {
                                        client.deleteCustomProvider(provider.providerId) { _ in
                                            onBack()
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                }
                            }
                        }
                        .padding(.top, 10)
                    }
                    .font(.callout)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                }

                // Card 3b: Models & Tier Availability for this registered API key
                if !providerDiscoveredModels.isEmpty {
                    compactCard {
                        VStack(alignment: .leading, spacing: 0) {
                            HStack {
                                Text("Models for this Key")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Color.secondary)
                                Spacer()
                                Text("\(providerDiscoveredModels.count) available")
                                    .font(.caption2)
                                    .foregroundStyle(Color.secondary)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)

                            Divider()

                            ScrollView {
                                LazyVStack(spacing: 0) {
                                    ForEach(Array(providerDiscoveredModels.prefix(40).enumerated()), id: \.element.id) { idx, model in
                                        HStack(spacing: 8) {
                                            Text(model.name)
                                                .font(.callout)
                                                .foregroundStyle(model.tierLocked ? Color.secondary : Color(nsColor: .labelColor))
                                                .lineLimit(1)
                                                .truncationMode(.tail)
                                            Spacer()
                                            if model.tierLocked {
                                                HStack(spacing: 4) {
                                                    Image(systemName: "lock.fill")
                                                        .font(.caption2)
                                                        .foregroundStyle(Color.orange)
                                                    Text("Paid Tier")
                                                        .font(.caption2.weight(.semibold))
                                                        .foregroundStyle(Color.orange)
                                                }
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(Color.orange.opacity(0.14))
                                                .clipShape(Capsule())
                                                .help(model.tierLockReason ?? "Requires Paid Tier API key")
                                            } else if let badge = model.tierBadgeText {
                                                let isPaid = model.isPaidBadge
                                                Text(badge)
                                                    .font(.caption2.weight(.semibold))
                                                    .foregroundStyle(isPaid ? Color.orange : Color.green)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(isPaid ? Color.orange.opacity(0.14) : Color.green.opacity(0.14))
                                                    .clipShape(Capsule())
                                            } else {
                                                Text("Available")
                                                    .font(.caption2)
                                                    .foregroundStyle(Color.secondary)
                                            }
                                        }
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 7)

                                        if idx < min(providerDiscoveredModels.count, 40) - 1 {
                                            Divider().padding(.leading, 14)
                                        }
                                    }
                                }
                            }
                            .frame(maxHeight: 200)
                        }
                    }
                }

                HStack(spacing: 6) {
                    Image(systemName: client.authStorageEncrypted ? "lock.shield.fill" : "lock.doc")
                        .font(.caption2)
                        .foregroundStyle(client.authStorageEncrypted ? Color.green : Color.orange)
                    Text(client.authStorageLabel)
                        .font(.caption2)
                        .foregroundStyle(Color.secondary)
                }
                .padding(.horizontal, 4)
            }
            .padding(22)
        }
        .onAppear {
            selectedModel = provider.defaultModel ?? providerModels.first ?? ""
            baseUrlDraft = provider.baseUrl ?? ""
        }
        .onChange(of: client.providerAuthNotice) { _, notice in
            guard let notice else { return }
            statusBanner = notice
            statusIsError = notice.lowercased().contains("failed")
            if !statusIsError {
                activeFlow = nil
                apiKeyInput = ""
            }
        }
        .sheet(isPresented: $showKeySheet) {
            VStack(alignment: .leading, spacing: 12) {
                Text("Connect \(provider.name)")
                    .font(.headline)
                Text("Paste your API key below. It is encrypted with AES-256-GCM using your macOS Keychain.")
                    .font(.caption)
                    .foregroundStyle(Color.secondary)
                SecureField("API key…", text: $apiKeyInput)
                    .textFieldStyle(.roundedBorder)
                    .font(.callout.monospaced())
                    .onSubmit {
                        saveKey()
                        showKeySheet = false
                    }
                HStack {
                    if let urlStr = provider.consoleUrl, let url = URL(string: urlStr) {
                        Button {
                            NSWorkspace.shared.open(url)
                        } label: {
                            Label("Get Paid API Key in Safari", systemImage: "key.fill")
                                .font(.caption)
                        }
                        .buttonStyle(.borderless)
                    }
                    Spacer()
                    Button("Cancel") { showKeySheet = false }
                        .buttonStyle(.bordered)
                    Button("Verify & Save") {
                        saveKey()
                        showKeySheet = false
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(apiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(18)
            .frame(width: 430)
        }
    }

    private var accountDisplayText: String {
        if let label = provider.accountLabel, !label.isEmpty {
            return label
        }
        if provider.authMethod == "env", let env = provider.apiKeyEnv {
            return "Env (\(env))"
        }
        if let masked = provider.maskedKey, !masked.isEmpty {
            return masked
        }
        return "\(providerVendorSubtitle(provider)) Account"
    }

    @ViewBuilder
    private func compactCard<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(nsColor: .controlBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(
                RoundedRectangle(cornerRadius: 12)
                    .stroke(Color.secondary.opacity(0.14), lineWidth: 1)
            )
    }

    private func launchSafariAuth() {
        isWorking = true
        statusBanner = nil
        client.startProviderSafariAuth(
            providerId: provider.providerId,
            clientId: oauthClientIdDraft,
            clientSecret: oauthClientSecretDraft
        ) { result in
            isWorking = false
            switch result {
            case .success(let start):
                activeFlow = start
            case .failure(let err):
                statusBanner = err.localizedDescription
                statusIsError = true
            }
        }
    }

    private func saveKey() {
        let trimmed = apiKeyInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isWorking = true
        statusBanner = "Verifying..."
        statusIsError = false
        client.setProviderApiKey(providerId: provider.providerId, apiKey: trimmed, verify: true) { result in
            isWorking = false
            switch result {
            case .success(let test):
                apiKeyInput = ""
                activeFlow = nil
                if let test, !test.ok {
                    statusBanner = "Saved, but check reported: \(test.error ?? "error")"
                    statusIsError = true
                } else {
                    let count = test?.modelCount.map { " (\($0) models)" } ?? ""
                    statusBanner = "Connected\(count)."
                    statusIsError = false
                }
            case .failure(let err):
                statusBanner = err.localizedDescription
                statusIsError = true
            }
        }
    }

    private func runTest() {
        isWorking = true
        statusBanner = "Testing..."
        statusIsError = false
        client.testProvider(provider.providerId) { res in
            isWorking = false
            if res.ok {
                let count = res.modelCount.map { " • \($0) models" } ?? ""
                statusBanner = "Verified in \(res.latencyMs)ms\(count)."
                statusIsError = false
            } else {
                statusBanner = res.error ?? "Connection failed."
                statusIsError = true
            }
        }
    }

    private func runLogout() {
        isWorking = true
        client.logoutProvider(provider.providerId) {
            isWorking = false
            activeFlow = nil
            statusBanner = "Signed out."
            statusIsError = false
        }
    }
}

// MARK: - Brand Icon Badge & Vendor Labels

private struct ProviderBrandBadge: View {
    let providerId: String
    let size: CGFloat

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                .fill(backgroundColor)
            Image(systemName: symbolName)
                .font(.system(size: size * 0.48, weight: .semibold))
                .foregroundStyle(foregroundColor)
        }
        .frame(width: size, height: size)
        .overlay(
            RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
                .stroke(Color.secondary.opacity(0.16), lineWidth: 0.75)
        )
    }

    private var symbolName: String {
        switch providerId {
        case "anthropic": return "sun.max.fill"
        case "openai": return "aqi.medium"
        case "gemini": return "sparkles"
        case "xai": return "xmark"
        case "openrouter": return "point.3.connected.trianglepath.dotted"
        case "github-models": return "chevron.left.forwardslash.chevron.right"
        case "deepseek": return "water.waves"
        case "groq": return "bolt.fill"
        case "together": return "square.grid.2x2.fill"
        case "ollama", "lmstudio", "vllm": return "desktopcomputer"
        default: return "cpu"
        }
    }

    private var backgroundColor: Color {
        switch providerId {
        case "anthropic": return Color(red: 0.85, green: 0.45, blue: 0.30)
        case "openai": return Color(nsColor: .textBackgroundColor)
        case "gemini": return Color.blue.opacity(0.14)
        case "xai": return Color.primary.opacity(0.1)
        case "openrouter": return Color.purple.opacity(0.15)
        case "github-models": return Color.primary.opacity(0.08)
        case "deepseek": return Color.indigo.opacity(0.15)
        case "groq": return Color.orange.opacity(0.16)
        case "together": return Color.teal.opacity(0.16)
        case "ollama", "lmstudio", "vllm": return Color.secondary.opacity(0.14)
        default: return Color.accentColor.opacity(0.14)
        }
    }

    private var foregroundColor: Color {
        switch providerId {
        case "anthropic": return Color.white
        case "openai": return Color.primary
        case "gemini": return Color.blue
        case "xai": return Color.primary
        case "openrouter": return Color.purple
        case "github-models": return Color.primary
        case "deepseek": return Color.indigo
        case "groq": return Color.orange
        case "together": return Color.teal
        default: return Color.primary
        }
    }
}

private func providerVendorSubtitle(_ prov: ProviderAuthInfo) -> String {
    switch prov.providerId {
    case "gemini": return "Google"
    case "anthropic": return "Anthropic"
    case "openai": return "OpenAI"
    case "xai": return "xAI"
    case "openrouter": return "OpenRouter"
    case "github-models": return "GitHub"
    case "deepseek": return "DeepSeek"
    case "groq": return "Groq"
    case "together": return "Together AI"
    case "ollama", "lmstudio", "vllm": return prov.baseUrl ?? "Localhost"
    default: return prov.api
    }
}

// MARK: - Add Custom Provider Sheet

private struct AddCustomProviderSheet: View {
    @ObservedObject var client: AnvilClient
    let onCreated: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var id: String = ""
    @State private var name: String = ""
    @State private var api: String = "openai-compatible"
    @State private var baseUrl: String = "https://"
    @State private var defaultModel: String = ""
    @State private var apiKey: String = ""
    @State private var errorText: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Add Custom Provider")
                .font(.headline)

            Form {
                TextField("Provider ID (e.g. fireworks)", text: $id)
                TextField("Display Name (e.g. Fireworks AI)", text: $name)
                Picker("API Protocol", selection: $api) {
                    Text("OpenAI-Compatible").tag("openai-compatible")
                    Text("Anthropic").tag("anthropic")
                    Text("Google Gemini").tag("gemini")
                }
                TextField("Base URL", text: $baseUrl)
                TextField("Default Model ID", text: $defaultModel)
                SecureField("API Key (optional now)", text: $apiKey)
            }
            .formStyle(.grouped)

            if let err = errorText {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(Color.red)
            }

            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                    .buttonStyle(.bordered)
                Button("Add Provider") {
                    let slug = id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    guard !slug.isEmpty else {
                        errorText = "Provider ID is required."
                        return
                    }
                    client.saveProviderConfig(
                        providerId: slug,
                        name: name.isEmpty ? slug : name,
                        api: api,
                        baseUrl: baseUrl.trimmingCharacters(in: .whitespacesAndNewlines),
                        defaultModel: defaultModel.trimmingCharacters(in: .whitespacesAndNewlines)
                    ) { res in
                        switch res {
                        case .success:
                            let key = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !key.isEmpty {
                                client.setProviderApiKey(providerId: slug, apiKey: key, verify: false) { _ in
                                    onCreated(slug)
                                    dismiss()
                                }
                            } else {
                                onCreated(slug)
                                dismiss()
                            }
                        case .failure(let err):
                            errorText = err.localizedDescription
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(18)
        .frame(width: 480, height: 390)
    }
}
