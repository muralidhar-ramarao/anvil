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
}

struct DiscoveredModel: Identifiable, Equatable {
    var id: String { "\(provider)/\(modelId)" }
    let provider: String
    let modelId: String
    let name: String
    let contextWindow: Int
    let supportsThinking: Bool
}

struct PermissionPrompt: Identifiable, Equatable {
    var id: String { requestId }
    let requestId: String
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
