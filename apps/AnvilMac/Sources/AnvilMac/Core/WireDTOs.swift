import Foundation

// MARK: - Strongly-Typed RPC v1 Wire DTOs

struct ModeDTO: Decodable {
    let name: String
    let badge: String?
    let description: String?
    let readOnly: Bool?

    func toDomain() -> ModeSummary {
        ModeSummary(
            name: name,
            badge: badge ?? name.uppercased(),
            description: description ?? "",
            readOnly: readOnly ?? false
        )
    }
}

struct AgentSummaryDTO: Decodable {
    let name: String
    let badge: String?
    let description: String?
    let readOnly: Bool?

    func toDomain() -> AgentSummary {
        AgentSummary(
            name: name,
            badge: badge ?? name.uppercased(),
            description: description ?? "",
            readOnly: readOnly ?? false
        )
    }
}

struct SessionDTO: Decodable {
    let id: String
    let title: String?
    let messageCount: Int?
    let updatedAt: Double?
    let model: String?
    let originalModel: String?
    let agent: String?
    let parentSessionId: String?
    let isSubagent: Bool?
    let isRunning: Bool?
    let needsPermission: Bool?

    func toDomain() -> SessionItem {
        SessionItem(
            id: id,
            title: title ?? id,
            messageCount: messageCount ?? 0,
            updatedAt: Date(timeIntervalSince1970: (updatedAt ?? 0) / 1000.0),
            model: model,
            originalModel: originalModel,
            agent: agent,
            parentSessionId: parentSessionId,
            isSubagent: isSubagent ?? (parentSessionId != nil),
            isRunning: isRunning ?? false,
            needsPermission: needsPermission ?? false
        )
    }
}

struct ProviderAuthDTO: Decodable {
    let providerId: String
    let name: String?
    let api: String?
    let baseUrl: String?
    let defaultModel: String?
    let apiKeyEnv: String?
    let isLocal: Bool?
    let isBuiltin: Bool?
    let enabled: Bool?
    let connected: Bool?
    let authMethod: String?
    let supportedAuth: String?
    let consoleUrl: String?
    let maskedKey: String?
    let accountLabel: String?
    let oauthClientIdConfigured: Bool?

    func toDomain() -> ProviderAuthInfo {
        ProviderAuthInfo(
            providerId: providerId,
            name: name ?? providerId,
            api: api ?? "openai-compatible",
            baseUrl: baseUrl,
            defaultModel: defaultModel,
            apiKeyEnv: apiKeyEnv,
            isLocal: isLocal ?? false,
            isBuiltin: isBuiltin ?? true,
            enabled: enabled ?? true,
            connected: connected ?? false,
            authMethod: authMethod ?? "none",
            supportedAuth: supportedAuth ?? "api_key",
            consoleUrl: consoleUrl,
            maskedKey: maskedKey,
            accountLabel: accountLabel,
            oauthClientIdConfigured: oauthClientIdConfigured ?? false
        )
    }
}

struct PluginDTO: Decodable {
    let filePath: String
    let name: String
    let scope: String?
    let enabled: Bool?
    let status: String?
    let error: String?
    let tools: [String]?
    let commands: [String]?
    let providers: [String]?
    let agents: [String]?
    let hooks: [String]?

    func toDomain() -> PluginInfo {
        PluginInfo(
            filePath: filePath,
            name: name,
            scope: scope ?? "global",
            enabled: enabled ?? true,
            status: status ?? "loaded",
            error: error,
            tools: tools ?? [],
            commands: commands ?? [],
            providers: providers ?? [],
            agents: agents ?? [],
            hooks: hooks ?? []
        )
    }
}

struct SkillDTO: Decodable {
    let name: String
    let slug: String
    let description: String?
    let instructions: String?
    let tags: [String]?
    let version: String?
    let source: String?
    let filePath: String?
    let enabled: Bool?

    func toDomain() -> SkillItem {
        SkillItem(
            name: name,
            slug: slug,
            description: description ?? "",
            instructions: instructions ?? "",
            tags: tags ?? [],
            version: version,
            source: source ?? "global",
            filePath: filePath ?? "",
            enabled: enabled ?? true
        )
    }
}

struct SlashCommandDTO: Decodable {
    let name: String
    let usage: String?
    let description: String?
    let source: String?

    func toDomain() -> SlashCommandItem {
        SlashCommandItem(
            name: name,
            usage: usage ?? "/\(name)",
            description: description ?? "",
            source: source ?? "builtin"
        )
    }
}

struct DiscoveredModelDTO: Decodable {
    let provider: String
    let id: String
    let name: String?
    let contextWindow: Int?
    let supportsThinking: Bool?
    let pricingTier: String?
    let tierLocked: Bool?
    let tierLockReason: String?
    let upgradeUrl: String?

    func toDomain() -> DiscoveredModel {
        DiscoveredModel(
            provider: provider,
            modelId: id,
            name: name ?? id,
            contextWindow: contextWindow ?? 128_000,
            supportsThinking: supportsThinking ?? false,
            pricingTier: pricingTier,
            tierLocked: tierLocked ?? false,
            tierLockReason: tierLockReason,
            upgradeUrl: upgradeUrl
        )
    }
}

struct ContextStatsDTO: Decodable {
    let contextWindow: Int?
    let totalEstimatedTokens: Int?
    let percentUsed: Int?
    let systemPromptTokens: Int?
    let toolSchemasTokens: Int?
    let toolSchemasCount: Int?
    let deferredMcpCount: Int?
    let hasCompaction: Bool?

    func toDomain() -> ContextStats {
        ContextStats(
            contextWindow: contextWindow ?? 200_000,
            totalEstimatedTokens: totalEstimatedTokens ?? 0,
            percentUsed: percentUsed ?? 0,
            systemPromptTokens: systemPromptTokens ?? 0,
            toolSchemasTokens: toolSchemasTokens ?? 0,
            toolSchemasCount: toolSchemasCount ?? 0,
            deferredMcpCount: deferredMcpCount ?? 0,
            hasCompaction: hasCompaction ?? false
        )
    }
}

struct UsageStatsDTO: Decodable {
    let inputTokens: Int?
    let outputTokens: Int?
    let cacheReadTokens: Int?
    let costUsd: Double?

    func toDomain() -> UsageStats {
        UsageStats(
            inputTokens: inputTokens ?? 0,
            outputTokens: outputTokens ?? 0,
            cacheReadTokens: cacheReadTokens ?? 0,
            costUsd: costUsd ?? 0
        )
    }
}

struct TurnLatencyDTO: Decodable {
    let model: String?
    let effort: String?
    let preflightMs: Int?
    let httpHeadersMs: Int?
    let ttftMs: Int?
    let firstTextMs: Int?
    let thinkingMs: Int?
    let streamMs: Int?
    let toolMs: Int?
    let totalMs: Int?
    let steps: Int?
    let outputTokens: Int?
    let tokensPerSec: Int?

    func toDomain() -> TurnLatencyStats {
        TurnLatencyStats(
            model: model ?? "",
            effort: effort ?? "medium",
            preflightMs: preflightMs ?? 0,
            httpHeadersMs: httpHeadersMs,
            ttftMs: ttftMs,
            firstTextMs: firstTextMs,
            thinkingMs: thinkingMs ?? 0,
            streamMs: streamMs ?? 0,
            toolMs: toolMs ?? 0,
            totalMs: totalMs ?? 0,
            steps: steps ?? 1,
            outputTokens: outputTokens ?? 0,
            tokensPerSec: tokensPerSec ?? 0
        )
    }
}

struct LatencySummaryDTO: Decodable {
    let count: Int?
    let last: TurnLatencyDTO?
    let avgTtftMs: Int?
    let p50TtftMs: Int?
    let p95TtftMs: Int?
    let avgHttpHeadersMs: Int?
    let avgPreflightMs: Int?
    let avgTotalMs: Int?
    let p95TotalMs: Int?

    func toDomain() -> LatencySummary {
        LatencySummary(
            count: count ?? 0,
            last: last?.toDomain(),
            avgTtftMs: avgTtftMs ?? 0,
            p50TtftMs: p50TtftMs ?? 0,
            p95TtftMs: p95TtftMs ?? 0,
            avgHttpHeadersMs: avgHttpHeadersMs ?? 0,
            avgPreflightMs: avgPreflightMs ?? 0,
            avgTotalMs: avgTotalMs ?? 0,
            p95TotalMs: p95TotalMs ?? 0
        )
    }
}

struct TodoItemDTO: Decodable {
    let id: String
    let content: String
    let status: String?
    let priority: String?

    func toDomain() -> TaskStepItem {
        TaskStepItem(
            id: id,
            content: content,
            status: status ?? "pending",
            priority: priority
        )
    }
}

enum WireDecoder {
    private static let decoder = JSONDecoder()

    static func decode<T: Decodable>(_ type: T.Type, from jsonObject: Any) -> T? {
        guard JSONSerialization.isValidJSONObject(jsonObject),
              let data = try? JSONSerialization.data(withJSONObject: jsonObject) else {
            return nil
        }
        return try? decoder.decode(T.self, from: data)
    }
}

// MARK: - Pure Testable Helpers (Slash Filtering & Queue Ordering)

enum SlashCommandMatcher {
    static func extractQuery(from draft: String, dismissedDraft: String?) -> String? {
        guard dismissedDraft != draft else { return nil }
        guard draft.hasPrefix("/") else { return nil }
        guard !draft.contains(where: { $0.isWhitespace }) else { return nil }
        return String(draft.dropFirst()).lowercased()
    }

    static func filter(commands: [SlashCommandItem], query: String) -> [SlashCommandItem] {
        let q = query.lowercased()
        if q.isEmpty { return commands }
        let prefixMatches = commands.filter { $0.name.lowercased().hasPrefix(q) }
        let nameContains = commands.filter {
            !$0.name.lowercased().hasPrefix(q) && $0.name.lowercased().contains(q)
        }
        let descContains = commands.filter {
            !$0.name.lowercased().contains(q) && $0.description.lowercased().contains(q)
        }
        return prefixMatches + nameContains + descContains
    }
}

enum SessionTreeBuilder {
    static func build(
        sessions: [SessionItem],
        runningIds: Set<String> = [],
        permissionWaitingIds: Set<String> = [],
        searchQuery: String = ""
    ) -> [SessionTreeNode] {
        let annotated = sessions.map { s in
            SessionItem(
                id: s.id,
                title: s.title,
                messageCount: s.messageCount,
                updatedAt: s.updatedAt,
                model: s.model,
                originalModel: s.originalModel,
                agent: s.agent,
                parentSessionId: s.parentSessionId,
                isSubagent: s.isSubagent,
                isRunning: s.isRunning || runningIds.contains(s.id),
                needsPermission: s.needsPermission || permissionWaitingIds.contains(s.id)
            )
        }

        let byId = Dictionary(uniqueKeysWithValues: annotated.map { ($0.id, $0) })
        var childrenByParent: [String: [SessionItem]] = [:]
        var roots: [SessionItem] = []

        for item in annotated {
            if let pid = item.parentSessionId, pid != item.id, byId[pid] != nil {
                childrenByParent[pid, default: []].append(item)
            } else {
                roots.append(item)
            }
        }

        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return roots.compactMap { root in
            let allChildren = (childrenByParent[root.id] ?? []).sorted { $0.updatedAt < $1.updatedAt }
            if q.isEmpty {
                return SessionTreeNode(parent: root, children: allChildren)
            }
            let rootMatches = root.title.lowercased().contains(q)
                || (root.agent?.lowercased().contains(q) ?? false)
            let matchingChildren = allChildren.filter {
                $0.title.lowercased().contains(q)
                    || ($0.agent?.lowercased().contains(q) ?? false)
            }
            if rootMatches {
                return SessionTreeNode(parent: root, children: allChildren)
            }
            if !matchingChildren.isEmpty {
                return SessionTreeNode(parent: root, children: matchingChildren)
            }
            return nil
        }
    }
}
