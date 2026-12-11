import Foundation

enum ChatEntryKind: Equatable {
    case user(agent: String)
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

struct AgentSummary: Identifiable, Equatable {
    var id: String { name }
    let name: String
    let badge: String
    let description: String
    let readOnly: Bool
}

struct McpServerSummary: Identifiable, Equatable {
    var id: String { name }
    let name: String
    let status: String
    let toolCount: Int
    let resourceCount: Int
    let error: String?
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
