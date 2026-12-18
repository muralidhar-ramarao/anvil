import Foundation

struct ProjectItem: Identifiable, Codable, Equatable, Hashable {
    var id: String { path }
    let path: String

    var name: String {
        let trimmed = path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
        let base = URL(fileURLWithPath: trimmed).lastPathComponent
        return base.isEmpty ? trimmed : base
    }

    var displayPath: String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        if path == home { return "~" }
        if path.hasPrefix(home + "/") {
            return "~" + path.dropFirst(home.count)
        }
        return path
    }
}

enum ConfigScope: String, CaseIterable, Identifiable, Equatable {
    case global
    case project

    var id: String { rawValue }

    var label: String {
        switch self {
        case .global: return "Global (~/.config/anvil)"
        case .project: return "Project (this workspace)"
        }
    }

    var shortLabel: String {
        switch self {
        case .global: return "Global"
        case .project: return "Project"
        }
    }
}

enum EffortLevel: String, CaseIterable, Identifiable, Equatable {
    case off
    case low
    case medium
    case high

    var id: String { rawValue }

    var label: String {
        switch self {
        case .off: return "Off"
        case .low: return "Low"
        case .medium: return "Medium"
        case .high: return "High"
        }
    }

    var shortLabel: String {
        switch self {
        case .off: return "Effort: Off"
        case .low: return "Effort: Low"
        case .medium: return "Effort: Med"
        case .high: return "Effort: High"
        }
    }

    var subtitle: String {
        switch self {
        case .off: return "Direct answers (no extended thinking)"
        case .low: return "Fast light reasoning (~2k tokens)"
        case .medium: return "Balanced reasoning (~8k tokens)"
        case .high: return "Deep reasoning (~24k tokens)"
        }
    }

    var icon: String {
        switch self {
        case .off: return "bolt.slash"
        case .low: return "hare"
        case .medium: return "brain"
        case .high: return "sparkles"
        }
    }
}

enum ToolPermissionAction: String, CaseIterable, Identifiable, Equatable {
    case allow
    case ask
    case deny

    var id: String { rawValue }

    var label: String {
        switch self {
        case .allow: return "Allow"
        case .ask: return "Ask"
        case .deny: return "Deny"
        }
    }
}

struct AgentPermissionRule: Identifiable, Equatable {
    let id: String
    var tool: String
    var pattern: String
    var action: ToolPermissionAction

    init(id: String = UUID().uuidString, tool: String, pattern: String = "", action: ToolPermissionAction) {
        self.id = id
        self.tool = tool
        self.pattern = pattern
        self.action = action
    }
}

struct AgentDetail: Identifiable, Equatable {
    var id: String { name }
    let name: String
    let badge: String
    let color: String
    let description: String
    let systemPrompt: String
    let model: String?
    let effort: EffortLevel?
    let readOnly: Bool
    let enabled: Bool
    let source: String // "builtin" | "global" | "project" | "config" | "extension"
    let allowedTools: [String]
    let deniedTools: [String]
    let allowedMcpServers: [String]? // nil = all MCP servers; [] = none; [...] = selected
    let permissions: [AgentPermissionRule]

    var isBuiltin: Bool { source == "builtin" }
}

enum AttachmentKind: String, Equatable {
    case image
    case text
}

struct ComposerAttachment: Identifiable, Equatable {
    let id: String
    let kind: AttachmentKind
    let name: String
    let mediaType: String?
    let base64Data: String?
    let textContent: String?
    let sizeBytes: Int

    var sizeLabel: String {
        if sizeBytes < 1024 { return "\(sizeBytes) B" }
        if sizeBytes < 1024 * 1024 { return "\(sizeBytes / 1024) KB" }
        return String(format: "%.1f MB", Double(sizeBytes) / (1024.0 * 1024.0))
    }
}

enum ChatEntryKind: Equatable {
    case user(agent: String, attachments: [String])
    case assistant(model: String?, thinking: String?)
    case tool(ToolExecution)
    case notice(level: String)
}

struct ChatEntry: Identifiable, Equatable {
    let id: String
    let kind: ChatEntryKind
    var text: String
    let timestamp: Date
}

struct ToolExecution: Identifiable, Equatable {
    let id: String
    let name: String
    let target: String
    var status: String // "running" | "done" | "error" | "denied"
    var output: String
    var diff: String?
    var durationMs: Int?
}

struct ModeSummary: Identifiable, Equatable {
    var id: String { name }
    let name: String
    let badge: String
    let description: String
    let readOnly: Bool
}

struct AgentSummary: Identifiable, Equatable {
    var id: String { name }
    let name: String
    let badge: String
    let description: String
    let readOnly: Bool
}

struct McpToolDetail: Identifiable, Equatable {
    var id: String { qualifiedName }
    let name: String
    let qualifiedName: String
    let description: String
    let parametersSummary: String
    let enabled: Bool
}

struct McpServerSummary: Identifiable, Equatable {
    var id: String { name }
    let name: String
    let status: String
    let enabled: Bool
    let source: String // "global" | "project" | "config"
    let toolCount: Int
    let resourceCount: Int
    let error: String?
    let disabledTools: [String]
    let tools: [McpToolDetail]
    let configJson: String
}

struct McpTestedTool: Identifiable, Equatable {
    var id: String { name }
    let name: String
    let description: String
    let parametersSummary: String
}

struct McpTestOutcome: Identifiable, Equatable {
    var id: String { name }
    let name: String
    let ok: Bool
    let durationMs: Int
    let error: String?
    let tools: [McpTestedTool]
    let resourcesCount: Int
    let promptsCount: Int
}

struct SessionItem: Identifiable, Equatable {
    let id: String
    let title: String
    let messageCount: Int
    let updatedAt: Date
    let model: String?
    let originalModel: String?
    let agent: String?
    let parentSessionId: String?
    let isSubagent: Bool
    let isRunning: Bool
    let needsPermission: Bool

    init(
        id: String,
        title: String,
        messageCount: Int,
        updatedAt: Date,
        model: String?,
        originalModel: String?,
        agent: String? = nil,
        parentSessionId: String? = nil,
        isSubagent: Bool = false,
        isRunning: Bool = false,
        needsPermission: Bool = false
    ) {
        self.id = id
        self.title = title
        self.messageCount = messageCount
        self.updatedAt = updatedAt
        self.model = model
        self.originalModel = originalModel
        self.agent = agent
        self.parentSessionId = parentSessionId
        self.isSubagent = isSubagent
        self.isRunning = isRunning
        self.needsPermission = needsPermission
    }

    var shortModelLabel: String? {
        guard let m = model, !m.isEmpty else { return nil }
        if let idx = m.lastIndex(of: "/") {
            return String(m[m.index(after: idx)...])
        }
        return m
    }
}

struct SessionTreeNode: Identifiable, Equatable {
    var id: String { parent.id }
    let parent: SessionItem
    let children: [SessionItem]

    var hasRunningChild: Bool {
        children.contains(where: \.isRunning)
    }

    var hasChildNeedingPermission: Bool {
        children.contains(where: \.needsPermission)
    }
}

enum RightPanelTab: String, CaseIterable, Identifiable, Equatable {
    case files
    case mcp
    case browser

    var id: String { rawValue }

    var label: String {
        switch self {
        case .files: return "Files"
        case .mcp: return "MCP"
        case .browser: return "Browser"
        }
    }

    var icon: String {
        switch self {
        case .files: return "folder"
        case .mcp: return "puzzlepiece"
        case .browser: return "globe"
        }
    }

    var shortcutHint: String {
        switch self {
        case .files: return "⌥⌘1"
        case .mcp: return "⌥⌘2"
        case .browser: return "⌥⌘3"
        }
    }
}

enum SettingsTab: String, CaseIterable, Identifiable, Equatable {
    case providers
    case models
    case mcp
    case plugins
    case skills

    var id: String { rawValue }

    var label: String {
        switch self {
        case .providers: return "Providers & Auth"
        case .models: return "Models"
        case .mcp: return "MCP Servers"
        case .plugins: return "Plugins"
        case .skills: return "Skills"
        }
    }

    var icon: String {
        switch self {
        case .providers: return "key.horizontal"
        case .models: return "cpu"
        case .mcp: return "puzzlepiece"
        case .plugins: return "puzzlepiece.extension"
        case .skills: return "wand.and.stars"
        }
    }
}

struct ProviderAuthInfo: Identifiable, Equatable {
    var id: String { providerId }
    let providerId: String
    let name: String
    let api: String
    let baseUrl: String?
    let defaultModel: String?
    let apiKeyEnv: String?
    let isLocal: Bool
    let isBuiltin: Bool
    let enabled: Bool
    let connected: Bool
    let authMethod: String // "oauth_pkce" | "oauth_device" | "api_key" | "env" | "local" | "none"
    let supportedAuth: String // "oauth_pkce" | "oauth_device" | "api_key" | "local"
    let consoleUrl: String?
    let maskedKey: String?
    let accountLabel: String?
    let oauthClientIdConfigured: Bool

    var statusLabel: String {
        if isLocal { return "Local" }
        guard connected else { return "Not Logged In" }
        switch authMethod {
        case "oauth_pkce", "oauth_device":
            return accountLabel ?? "Logged In (Safari)"
        case "env":
            return "Connected (Env)"
        case "api_key":
            return accountLabel ?? "Logged In"
        default:
            return "Connected"
        }
    }
}

struct ProviderAuthFlowStart: Equatable {
    let flowId: String
    let providerId: String
    let mode: String // "oauth_pkce" | "oauth_device" | "guided_api_key"
    let authUrl: String
    let userCode: String?
    let message: String
}

struct ProviderTestResult: Equatable {
    let ok: Bool
    let latencyMs: Int
    let modelCount: Int?
    let error: String?
}

struct PluginInfo: Identifiable, Equatable {
    var id: String { filePath }
    let filePath: String
    let name: String
    let scope: String // "global" | "project" | "config"
    let enabled: Bool
    let status: String // "loaded" | "disabled" | "blocked" | "error"
    let error: String?
    let tools: [String]
    let commands: [String]
    let providers: [String]
    let agents: [String]
    let hooks: [String]
}

struct SkillItem: Identifiable, Equatable {
    var id: String { "\(source):\(slug)" }
    let name: String
    let slug: String
    let description: String
    let instructions: String
    let tags: [String]
    let version: String?
    let source: String // "global" | "project"
    let filePath: String
    let enabled: Bool
}

struct SlashCommandItem: Identifiable, Equatable {
    var id: String { "\(source):\(name)" }
    let name: String
    let usage: String
    let description: String
    let source: String // "builtin" | "plugin" | "mcp"

    var takesArguments: Bool {
        usage.contains("[") || usage.contains("<")
    }

    var argumentHint: String? {
        let prefix = "/\(name)"
        guard usage.hasPrefix(prefix) else { return nil }
        let rest = usage.dropFirst(prefix.count).trimmingCharacters(in: .whitespaces)
        return rest.isEmpty ? nil : rest
    }
}

struct QueuedMessage: Identifiable, Equatable {
    let id: String
    var text: String
    var attachments: [ComposerAttachment]
    let createdAt: Date
}

struct DiscoveredModel: Identifiable, Equatable {
    var id: String { "\(provider)/\(modelId)" }
    let provider: String
    let modelId: String
    let name: String
    let contextWindow: Int
    let supportsThinking: Bool
    let pricingTier: String? // "free" | "local" | "paid"
    let tierLocked: Bool
    let tierLockReason: String?
    let upgradeUrl: String?

    init(
        provider: String,
        modelId: String,
        name: String,
        contextWindow: Int,
        supportsThinking: Bool,
        pricingTier: String? = nil,
        tierLocked: Bool = false,
        tierLockReason: String? = nil,
        upgradeUrl: String? = nil
    ) {
        self.provider = provider
        self.modelId = modelId
        self.name = name
        self.contextWindow = contextWindow
        self.supportsThinking = supportsThinking
        self.pricingTier = pricingTier
        self.tierLocked = tierLocked
        self.tierLockReason = tierLockReason
        self.upgradeUrl = upgradeUrl
    }

    var tierBadgeText: String? {
        if tierLocked { return nil }
        switch pricingTier {
        case "free": return "Free"
        case "local": return "Local"
        case "paid": return "Paid"
        default: return nil
        }
    }

    var isPaidBadge: Bool {
        pricingTier == "paid" && !tierLocked
    }

    func menuRowTitle(useFullId: Bool = false) -> String {
        let base = useFullId ? id : name
        if tierLocked {
            return "\(base) — Paid (Locked)"
        }
        if let badge = tierBadgeText {
            return "\(base) — \(badge)"
        }
        return base
    }
}

struct PermissionPrompt: Identifiable, Equatable {
    var id: String { requestId }
    let requestId: String
    let sessionId: String
    let agentName: String?
    let tool: String
    let target: String
    let description: String
    let argsPretty: String
}

struct ContextStats: Equatable {
    var contextWindow: Int = 200_000
    var totalEstimatedTokens: Int = 0
    var percentUsed: Int = 0
    var systemPromptTokens: Int = 0
    var toolSchemasTokens: Int = 0
    var toolSchemasCount: Int = 0
    var deferredMcpCount: Int = 0
    var hasCompaction: Bool = false
}

struct UsageStats: Equatable {
    var inputTokens: Int = 0
    var outputTokens: Int = 0
    var cacheReadTokens: Int = 0
    var costUsd: Double = 0
}

struct TurnLatencyStats: Equatable {
    var model: String = ""
    var effort: String = "medium"
    var preflightMs: Int = 0
    var httpHeadersMs: Int? = nil
    var ttftMs: Int? = nil
    var firstTextMs: Int? = nil
    var thinkingMs: Int = 0
    var streamMs: Int = 0
    var toolMs: Int = 0
    var totalMs: Int = 0
    var steps: Int = 1
    var outputTokens: Int = 0
    var tokensPerSec: Int = 0

    static func formatMs(_ ms: Int?) -> String {
        guard let ms else { return "—" }
        if ms < 1000 { return "\(ms)ms" }
        return String(format: "%.2fs", Double(ms) / 1000.0)
    }
}

struct LatencySummary: Equatable {
    var count: Int = 0
    var last: TurnLatencyStats? = nil
    var avgTtftMs: Int = 0
    var p50TtftMs: Int = 0
    var p95TtftMs: Int = 0
    var avgHttpHeadersMs: Int = 0
    var avgPreflightMs: Int = 0
    var avgTotalMs: Int = 0
    var p95TotalMs: Int = 0
}

struct TaskStepItem: Identifiable, Equatable {
    let id: String
    let content: String
    let status: String // "pending" | "in_progress" | "completed" | "cancelled"
    let priority: String?
}
