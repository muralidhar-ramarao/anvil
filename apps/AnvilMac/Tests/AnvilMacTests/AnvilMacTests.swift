import XCTest
@testable import AnvilMac

final class AnvilMacTests: XCTestCase {

    // MARK: - SlashCommandMatcher

    func testSlashCommandMatcherExtractsQueryAndHidesOnWhitespace() {
        XCTAssertEqual(SlashCommandMatcher.extractQuery(from: "/", dismissedDraft: nil), "")
        XCTAssertEqual(SlashCommandMatcher.extractQuery(from: "/clear", dismissedDraft: nil), "clear")
        XCTAssertEqual(SlashCommandMatcher.extractQuery(from: "/CLEAR", dismissedDraft: nil), "clear")
        // Must dismiss as soon as any whitespace is entered
        XCTAssertNil(SlashCommandMatcher.extractQuery(from: "/clear ", dismissedDraft: nil))
        XCTAssertNil(SlashCommandMatcher.extractQuery(from: "/compact focus", dismissedDraft: nil))
        XCTAssertNil(SlashCommandMatcher.extractQuery(from: "hello /clear", dismissedDraft: nil))
        // Escape dismissal suppresses exact draft
        XCTAssertNil(SlashCommandMatcher.extractQuery(from: "/clear", dismissedDraft: "/clear"))
        XCTAssertEqual(SlashCommandMatcher.extractQuery(from: "/clea", dismissedDraft: "/clear"), "clea")
    }

    func testSlashCommandMatcherPrioritizesPrefixOverSubstringOverDescription() {
        let commands = [
            SlashCommandItem(name: "help", usage: "/help", description: "Show all commands", source: "builtin"),
            SlashCommandItem(name: "clear", usage: "/clear", description: "Clear session messages", source: "builtin"),
            SlashCommandItem(name: "compact", usage: "/compact [focus]", description: "Compact and clear old context", source: "builtin"),
            SlashCommandItem(name: "unclear", usage: "/unclear", description: "Dummy substring match", source: "plugin"),
        ]

        let results = SlashCommandMatcher.filter(commands: commands, query: "clear")
        XCTAssertEqual(results.map(\.name), ["clear", "unclear", "compact"])

        let compactResults = SlashCommandMatcher.filter(commands: commands, query: "comp")
        XCTAssertEqual(compactResults.map(\.name), ["compact"])
    }

    // MARK: - Codable WireDTO Decoding

    func testWireDecoderDecodesLatencySummaryDTO() {
        let raw: [String: Any] = [
            "count": 3,
            "avgTtftMs": 420,
            "p50TtftMs": 390,
            "p95TtftMs": 810,
            "avgHttpHeadersMs": 180,
            "avgPreflightMs": 14,
            "avgTotalMs": 1450,
            "p95TotalMs": 2600,
            "last": [
                "model": "gemini/gemini-3.5-flash-lite",
                "effort": "low",
                "preflightMs": 12,
                "httpHeadersMs": 175,
                "ttftMs": 390,
                "firstTextMs": 480,
                "thinkingMs": 90,
                "streamMs": 1100,
                "toolMs": 0,
                "totalMs": 1120,
                "steps": 1,
                "outputTokens": 95,
                "tokensPerSec": 86,
            ],
        ]

        let dto = WireDecoder.decode(LatencySummaryDTO.self, from: raw)
        XCTAssertNotNil(dto)
        let summary = dto!.toDomain()
        XCTAssertEqual(summary.count, 3)
        XCTAssertEqual(summary.avgTtftMs, 420)
        XCTAssertEqual(summary.p95TtftMs, 810)
        XCTAssertEqual(summary.last?.model, "gemini/gemini-3.5-flash-lite")
        XCTAssertEqual(summary.last?.httpHeadersMs, 175)
        XCTAssertEqual(summary.last?.ttftMs, 390)
        XCTAssertEqual(summary.last?.tokensPerSec, 86)
    }

    func testWireDecoderDecodesProviderAuthAndSessionDTOs() {
        let rawProviders: [[String: Any]] = [
            [
                "providerId": "gemini",
                "name": "Google Gemini",
                "api": "gemini",
                "connected": true,
                "authMethod": "oauth_pkce",
                "supportedAuth": "oauth_pkce",
                "accountLabel": "dev@example.com",
                "isBuiltin": true,
                "isLocal": false,
            ]
        ]

        let providers = WireDecoder.decode([ProviderAuthDTO].self, from: rawProviders)?.map { $0.toDomain() }
        XCTAssertEqual(providers?.count, 1)
        XCTAssertEqual(providers?.first?.providerId, "gemini")
        XCTAssertEqual(providers?.first?.connected, true)
        XCTAssertEqual(providers?.first?.accountLabel, "dev@example.com")

        let rawSessions: [[String: Any]] = [
            [
                "id": "sess-123",
                "title": "Audit Anvil",
                "messageCount": 12,
                "updatedAt": 1_700_000_000_000.0,
                "model": "gemini/gemini-3.8-flash",
                "originalModel": "gemini/gemini-3.8-flash",
            ]
        ]
        let sessions = WireDecoder.decode([SessionDTO].self, from: rawSessions)?.map { $0.toDomain() }
        XCTAssertEqual(sessions?.count, 1)
        XCTAssertEqual(sessions?.first?.id, "sess-123")
        XCTAssertEqual(sessions?.first?.shortModelLabel, "gemini-3.8-flash")

        let rawTodos: [[String: Any]] = [
            ["id": "1", "content": "Inspect auth flow", "status": "completed"],
            ["id": "2", "content": "Implement token refresh", "status": "in_progress", "priority": "high"],
            ["id": "3", "content": "Run unit tests", "status": "pending"],
        ]
        let steps = WireDecoder.decode([TodoItemDTO].self, from: rawTodos)?.map { $0.toDomain() }
        XCTAssertEqual(steps?.count, 3)
        XCTAssertEqual(steps?[0].status, "completed")
        XCTAssertEqual(steps?[1].content, "Implement token refresh")
        XCTAssertEqual(steps?[1].status, "in_progress")
        XCTAssertEqual(steps?[2].status, "pending")
    }

    func testTurnLatencyFormatting() {
        XCTAssertEqual(TurnLatencyStats.formatMs(nil), "—")
        XCTAssertEqual(TurnLatencyStats.formatMs(240), "240ms")
        XCTAssertEqual(TurnLatencyStats.formatMs(1850), "1.85s")
    }

    func testTranscriptBlockBuilderFoldsConsecutiveToolEntries() {
        let now = Date()
        let t1 = ToolExecution(id: "1", name: "read", target: "a.ts", status: "done", output: "ok", diff: nil, durationMs: 12)
        let t2 = ToolExecution(id: "2", name: "bash", target: "npm test", status: "done", output: "pass", diff: nil, durationMs: 420)
        let t3 = ToolExecution(id: "3", name: "edit", target: "a.ts", status: "done", output: "edited", diff: "+ok", durationMs: 8)

        let entries: [ChatEntry] = [
            ChatEntry(id: "u1", kind: .user(agent: "default", attachments: []), text: "Fix bug", timestamp: now),
            ChatEntry(id: "e1", kind: .tool(t1), text: "", timestamp: now),
            ChatEntry(id: "e2", kind: .tool(t2), text: "", timestamp: now),
            ChatEntry(id: "a1", kind: .assistant(model: "gemini", thinking: "hmm"), text: "Done", timestamp: now),
            ChatEntry(id: "e3", kind: .tool(t3), text: "", timestamp: now),
        ]

        let blocks = TranscriptBlockBuilder.build(from: entries)
        XCTAssertEqual(blocks.count, 4)

        if case .entry(let first) = blocks[0] {
            XCTAssertEqual(first.id, "u1")
        } else {
            XCTFail("Expected user entry first")
        }

        if case .toolGroup(_, let grouped) = blocks[1] {
            XCTAssertEqual(grouped.map(\.name), ["read", "bash"])
        } else {
            XCTFail("Expected grouped tool block second")
        }

        if case .entry(let third) = blocks[2] {
            XCTAssertEqual(third.id, "a1")
        } else {
            XCTFail("Expected assistant entry third")
        }

        if case .toolGroup(_, let single) = blocks[3] {
            XCTAssertEqual(single.map(\.name), ["edit"])
        } else {
            XCTFail("Expected single tool group fourth")
        }
    }

    func testSessionTreeBuilderGroupsSubSessionsAndPropagatesRunningState() {
        let now = Date()
        let raw: [[String: Any]] = [
            [
                "id": "parent-1",
                "title": "Build feature",
                "messageCount": 6,
                "updatedAt": now.timeIntervalSince1970 * 1000.0,
                "model": "gemini/gemini-3.5-flash-lite",
            ],
            [
                "id": "sub-1",
                "title": "[explore] Audit auth",
                "messageCount": 4,
                "updatedAt": (now.timeIntervalSince1970 - 10) * 1000.0,
                "agent": "explore",
                "parentSessionId": "parent-1",
                "isSubagent": true,
            ],
            [
                "id": "sub-2",
                "title": "[explore] Audit RPC",
                "messageCount": 2,
                "updatedAt": (now.timeIntervalSince1970 - 5) * 1000.0,
                "agent": "explore",
                "parentSessionId": "parent-1",
                "isSubagent": true,
            ],
        ]

        let sessions = WireDecoder.decode([SessionDTO].self, from: raw)!.map { $0.toDomain() }
        let tree = SessionTreeBuilder.build(
            sessions: sessions,
            runningIds: ["sub-2"],
            permissionWaitingIds: ["sub-1"]
        )

        XCTAssertEqual(tree.count, 1)
        XCTAssertEqual(tree[0].parent.id, "parent-1")
        XCTAssertEqual(tree[0].children.map(\.id), ["sub-1", "sub-2"])
        XCTAssertTrue(tree[0].hasRunningChild)
        XCTAssertTrue(tree[0].hasChildNeedingPermission)
        XCTAssertEqual(tree[0].children[0].isRunning, false)
        XCTAssertEqual(tree[0].children[0].needsPermission, true)
        XCTAssertEqual(tree[0].children[1].isRunning, true)
        XCTAssertEqual(tree[0].children[1].needsPermission, false)

        // Searching by child title surfaces parent + matching child
        let filtered = SessionTreeBuilder.build(sessions: sessions, searchQuery: "Audit RPC")
        XCTAssertEqual(filtered.count, 1)
        XCTAssertEqual(filtered[0].children.map(\.id), ["sub-2"])
    }

    @MainActor
    func testBrowserControllerMultiTabAndConsoleCapture() {
        let controller = BrowserController(ephemeral: true)
        XCTAssertEqual(controller.tabs.count, 1)
        let firstId = controller.activeTabId
        XCTAssertFalse(firstId.isEmpty)

        let secondId = controller.createTab(initialUrl: nil, select: true)
        XCTAssertEqual(controller.tabs.count, 2)
        XCTAssertEqual(controller.activeTabId, secondId)

        controller.handleConsoleMessage(tabId: secondId, body: [
            "level": "error",
            "message": "ReferenceError: foo is not defined",
            "source": "main.js:10",
            "timestamp": 1_700_000_000_000,
        ])
        controller.handleConsoleMessage(tabId: secondId, body: [
            "level": "network",
            "message": "GET /api/items -> HTTP 500",
            "source": "fetch",
        ])
        XCTAssertEqual(controller.activeConsoleLogs.count, 2)
        XCTAssertEqual(controller.activeErrorCount, 2)

        // Switching back to first tab isolates per-tab console logs
        XCTAssertTrue(controller.switchTab(id: firstId))
        XCTAssertEqual(controller.activeConsoleLogs.count, 0)

        // Closing second tab leaves first tab active
        XCTAssertTrue(controller.closeTab(id: secondId))
        XCTAssertEqual(controller.tabs.count, 1)
        XCTAssertEqual(controller.activeTabId, firstId)

        // Closing the last remaining tab replaces it with a fresh blank tab
        XCTAssertTrue(controller.closeTab(id: firstId))
        XCTAssertEqual(controller.tabs.count, 1)
        XCTAssertNotEqual(controller.activeTabId, firstId)
        XCTAssertTrue(controller.currentUrl.isEmpty)

        // closeOtherTabs & closeAllTabs
        let keptId = controller.activeTabId
        let extra1 = controller.createTab(initialUrl: nil, select: false)
        let extra2 = controller.createTab(initialUrl: nil, select: true)
        XCTAssertEqual(controller.tabs.count, 3)
        XCTAssertNotEqual(extra1, extra2)

        controller.closeOtherTabs(keeping: keptId)
        XCTAssertEqual(controller.tabs.count, 1)
        XCTAssertEqual(controller.activeTabId, keptId)

        _ = controller.createTab(initialUrl: nil, select: true)
        XCTAssertEqual(controller.tabs.count, 2)
        controller.closeAllTabs()
        XCTAssertEqual(controller.tabs.count, 1)
        XCTAssertNotEqual(controller.activeTabId, keptId)
        XCTAssertTrue(controller.currentUrl.isEmpty)

        let tabDisplay = BrowserTabSummaryItem(id: "tab-9", title: "", url: "http://localhost:3000/app", isLoading: false, errorCount: 0)
        XCTAssertEqual(tabDisplay.displayTitle, "localhost")
    }

    func testDiscoveredModelDecodesTierBadgesAndLockMetadata() {
        let raw: [[String: Any]] = [
            [
                "provider": "openrouter",
                "id": "meta/llama-3:free",
                "name": "Llama 3 Free",
                "pricingTier": "free",
                "upgradeUrl": "https://openrouter.ai/keys",
            ],
            [
                "provider": "gemini",
                "id": "gemini-4-neon",
                "name": "Gemini 4 Neon",
                "pricingTier": "paid",
                "tierLocked": true,
                "tierLockReason": "Requires Paid Tier API key (Free Tier quota is 0)",
                "upgradeUrl": "https://aistudio.google.com/apikey",
            ],
            [
                "provider": "ollama",
                "id": "qwen3-coder:latest",
                "name": "qwen3-coder:latest",
                "pricingTier": "local",
            ],
            [
                "provider": "anthropic",
                "id": "claude-sonnet-4-5",
                "name": "Claude Sonnet 4.5",
                "pricingTier": "paid",
                "upgradeUrl": "https://console.anthropic.com/settings/keys",
            ],
        ]

        let decoded = WireDecoder.decode([DiscoveredModelDTO].self, from: raw)!.map { $0.toDomain() }
        XCTAssertEqual(decoded.count, 4)
        XCTAssertEqual(decoded[0].tierBadgeText, "Free")
        XCTAssertFalse(decoded[0].tierLocked)
        XCTAssertEqual(decoded[0].menuRowTitle(), "Llama 3 Free — Free")

        XCTAssertTrue(decoded[1].tierLocked)
        XCTAssertNil(decoded[1].tierBadgeText)
        XCTAssertEqual(decoded[1].upgradeUrl, "https://aistudio.google.com/apikey")
        XCTAssertEqual(decoded[1].menuRowTitle(), "Gemini 4 Neon — Paid (Locked)")

        XCTAssertEqual(decoded[2].tierBadgeText, "Local")
        XCTAssertEqual(decoded[2].menuRowTitle(), "qwen3-coder:latest — Local")

        XCTAssertFalse(decoded[3].tierLocked)
        XCTAssertTrue(decoded[3].isPaidBadge)
        XCTAssertEqual(decoded[3].tierBadgeText, "Paid")
        XCTAssertEqual(decoded[3].menuRowTitle(), "Claude Sonnet 4.5 — Paid")
    }

    func testMarkdownSegmentParserSplitsProseAndFencedCodeBlocks() {
        let md = """
        Here is a summary:

        ```swift
        let x = 42
        print(x)
        ```

        And a nested markdown block:

        ````markdown
        # Title
        ```ts
        const a = 1
        ```
        ````
        """
        let segments = MarkdownSegmentParser.parse(md)
        XCTAssertEqual(segments.count, 4)
        XCTAssertEqual(segments[0], .prose("Here is a summary:\n"))
        XCTAssertEqual(segments[1], .codeBlock(language: "swift", code: "let x = 42\nprint(x)"))
        XCTAssertEqual(segments[2], .prose("\nAnd a nested markdown block:\n"))
        XCTAssertEqual(
            segments[3],
            .codeBlock(language: "markdown", code: "# Title\n```ts\nconst a = 1\n```")
        )
    }

    func testChatTimestampFormatterFormatsSameDayAndPriorDay() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let locale = Locale(identifier: "en_US_POSIX")

        let now = calendar.date(from: DateComponents(year: 2026, month: 12, day: 17, hour: 15, minute: 30, second: 0))!
        let earlierToday = calendar.date(from: DateComponents(year: 2026, month: 12, day: 17, hour: 15, minute: 10, second: 8))!
        let yesterday = calendar.date(from: DateComponents(year: 2026, month: 12, day: 16, hour: 9, minute: 45, second: 0))!

        let sameDayText = ChatTimestampFormatter.compact(earlierToday, now: now, calendar: calendar, locale: locale)
        XCTAssertFalse(sameDayText.contains("Dec"))
        XCTAssertTrue(sameDayText.contains("3:10") || sameDayText.contains("15:10"))

        let priorDayText = ChatTimestampFormatter.compact(yesterday, now: now, calendar: calendar, locale: locale)
        XCTAssertTrue(priorDayText.contains("Dec"))
        XCTAssertTrue(priorDayText.contains("16"))

        let detailedText = ChatTimestampFormatter.detailed(earlierToday, calendar: calendar, locale: locale)
        XCTAssertTrue(detailedText.contains("2026"))
        XCTAssertTrue(detailedText.contains("08"))
    }

    func testWorkingHourglassPhaseDrainsThenAutoFlips() {
        let start = WorkingHourglassPhase.evaluate(cycleProgress: 0.0)
        XCTAssertEqual(start.sandProgress, 0.0, accuracy: 0.001)
        XCTAssertEqual(start.rotationDegrees, 0.0, accuracy: 0.001)

        let midDrain = WorkingHourglassPhase.evaluate(cycleProgress: 0.39)
        XCTAssertEqual(midDrain.sandProgress, 0.5, accuracy: 0.02)
        XCTAssertEqual(midDrain.rotationDegrees, 0.0, accuracy: 0.001)
        XCTAssertEqual(midDrain.streamOpacity, 1.0, accuracy: 0.01)

        let midFlip = WorkingHourglassPhase.evaluate(cycleProgress: 0.89)
        XCTAssertEqual(midFlip.sandProgress, 1.0, accuracy: 0.001)
        XCTAssertEqual(midFlip.rotationDegrees, 90.0, accuracy: 1.0)
        XCTAssertEqual(midFlip.streamOpacity, 0.0, accuracy: 0.001)

        let endFlip = WorkingHourglassPhase.evaluate(cycleProgress: 0.999)
        XCTAssertGreaterThan(endFlip.rotationDegrees, 175.0)
    }

    func testAnvilLayoutMetricsClampsThreeSegmentWidths() {
        let clampedLeft = AnvilLayoutMetrics.clampLeftWidth(900, windowWidth: 1200, rightWidth: 340)
        XCTAssertLessThanOrEqual(clampedLeft, 1200 - 340 - AnvilLayoutMetrics.minCenterWidth)
        XCTAssertGreaterThanOrEqual(clampedLeft, AnvilLayoutMetrics.minLeftWidth)

        let clampedProjects = AnvilLayoutMetrics.clampProjectsSubWidth(400, totalLeftWidth: 340)
        XCTAssertLessThanOrEqual(clampedProjects, 340 - 165)
        XCTAssertGreaterThanOrEqual(clampedProjects, AnvilLayoutMetrics.minProjectsSubWidth)

        let clampedRight = AnvilLayoutMetrics.clampRightWidth(800, windowWidth: 1200, leftWidth: 390)
        XCTAssertLessThanOrEqual(clampedRight, 1200 - 390 - AnvilLayoutMetrics.minCenterWidth)
        XCTAssertGreaterThanOrEqual(clampedRight, AnvilLayoutMetrics.minRightWidth)

        let clampedTerminal = AnvilLayoutMetrics.clampTerminalHeight(900, totalCenterHeight: 600)
        XCTAssertEqual(clampedTerminal, 600 - AnvilLayoutMetrics.minChatHeight)
        XCTAssertEqual(AnvilLayoutMetrics.clampTerminalHeight(40, totalCenterHeight: 600), AnvilLayoutMetrics.minTerminalHeight)
    }

    func testUnifiedSearchEngineFindsSessionsMessagesFilesAndActions() {
        let now = Date()
        let sessions = [
            SessionItem(id: "s1", title: "Fix Terminal Split", messageCount: 4, updatedAt: now, model: "openai/gpt-4.1", originalModel: "openai/gpt-4.1", agent: "default", parentSessionId: nil, isSubagent: false, isRunning: false, needsPermission: false),
            SessionItem(id: "s2", title: "Refactor Router", messageCount: 2, updatedAt: now, model: nil, originalModel: nil, agent: nil, parentSessionId: nil, isSubagent: false, isRunning: false, needsPermission: false),
        ]
        let messages = [
            UnifiedSearchMessageInput(id: "m1", senderLabel: "You", text: "Please check the terminal tab layout", timestamp: now),
            UnifiedSearchMessageInput(id: "m2", senderLabel: "Anvil", text: "All tests pass.", timestamp: now),
        ]
        let files = [
            "apps/AnvilMac/Sources/AnvilMac/Views/Terminal/TerminalPanelView.swift",
            "src/core/rpc.ts",
        ]
        let cmds = [
            SlashCommandItem(name: "compact", usage: "/compact", description: "Compact conversation context", source: "builtin"),
        ]

        // Empty query returns instant Command Palette items
        let emptyResults = UnifiedSearchEngine.search(
            query: "",
            sessions: sessions,
            messages: messages,
            workspaceFiles: files,
            slashCommands: cmds,
            activeMode: "build"
        )
        XCTAssertTrue(emptyResults.contains(where: { $0.payload == .toggleTerminal }))
        XCTAssertTrue(emptyResults.contains(where: { $0.payload == .switchSession(sessionId: "s1") }))

        // Query "terminal" spans sessions, messages, files, and built-in actions
        let results = UnifiedSearchEngine.search(
            query: "terminal",
            sessions: sessions,
            messages: messages,
            workspaceFiles: files,
            slashCommands: cmds,
            activeMode: "build"
        )
        XCTAssertTrue(results.contains(where: { $0.payload == .switchSession(sessionId: "s1") }))
        XCTAssertTrue(results.contains(where: { $0.payload == .jumpToMessage(entryId: "m1") }))
        XCTAssertTrue(results.contains(where: { $0.payload == .insertFileReference(relativePath: "apps/AnvilMac/Sources/AnvilMac/Views/Terminal/TerminalPanelView.swift") }))
        XCTAssertTrue(results.contains(where: { $0.payload == .toggleTerminal }))
    }

    @MainActor
    func testTerminalManagerMultiTabLifecycle() {
        let manager = TerminalManager()
        XCTAssertTrue(manager.tabs.isEmpty)

        let t1 = manager.createTab(cwd: "/tmp", title: "zsh", autoStart: false)
        let t2 = manager.createTab(cwd: "/tmp", title: "dev", autoStart: false)
        XCTAssertEqual(manager.tabs.count, 2)
        XCTAssertEqual(manager.activeTabId, t2.id)

        manager.renameTab(id: t2.id, newTitle: "api-server")
        XCTAssertEqual(manager.activeTab?.displayTitle, "api-server")

        manager.selectTab(id: t1.id)
        XCTAssertEqual(manager.activeTabId, t1.id)

        manager.closeTab(id: t1.id)
        XCTAssertEqual(manager.tabs.count, 1)
        XCTAssertEqual(manager.activeTabId, t2.id)

        manager.closeAllTabs()
        XCTAssertTrue(manager.tabs.isEmpty)
        XCTAssertNil(manager.activeTabId)
    }

    func testUserTurnMarkerBuilderExtractsNumberedUserPromptsWithTimestamps() {
        let t1 = Date(timeIntervalSince1970: 1_700_000_000)
        let t2 = Date(timeIntervalSince1970: 1_700_000_120)
        let entries: [ChatEntry] = [
            ChatEntry(id: "u1", kind: .user(agent: "default", attachments: []), text: "First question\nwith newline", timestamp: t1),
            ChatEntry(id: "a1", kind: .assistant(model: "gpt-4.1", thinking: nil), text: "Answer 1", timestamp: t1.addingTimeInterval(5)),
            ChatEntry(id: "n1", kind: .notice(level: "info"), text: "Warm-up complete", timestamp: t1.addingTimeInterval(6)),
            ChatEntry(id: "u2", kind: .user(agent: "default", attachments: ["diagram.png"]), text: "", timestamp: t2),
        ]

        let markers = UserTurnMarkerBuilder.build(from: entries)
        XCTAssertEqual(markers.count, 2)
        XCTAssertEqual(markers[0].id, "u1")
        XCTAssertEqual(markers[0].index, 1)
        XCTAssertEqual(markers[0].preview, "First question with newline")
        XCTAssertEqual(markers[0].timestamp, t1)

        XCTAssertEqual(markers[1].id, "u2")
        XCTAssertEqual(markers[1].index, 2)
        XCTAssertEqual(markers[1].preview, "Attached: diagram.png")
        XCTAssertEqual(markers[1].timestamp, t2)
    }
}
