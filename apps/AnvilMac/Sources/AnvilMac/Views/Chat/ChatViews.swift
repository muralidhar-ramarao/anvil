import AppKit
import SwiftUI

// MARK: - Transcript Grouping (Fold Consecutive Tool Executions)

enum TranscriptBlock: Identifiable {
    case entry(ChatEntry)
    case toolGroup(id: String, tools: [ToolExecution])

    var id: String {
        switch self {
        case .entry(let entry): return entry.id
        case .toolGroup(let id, _): return id
        }
    }
}

enum TranscriptBlockBuilder {
    static func build(from entries: [ChatEntry]) -> [TranscriptBlock] {
        var blocks: [TranscriptBlock] = []
        var pendingTools: [ToolExecution] = []
        var pendingGroupId: String? = nil

        func flushPendingTools() {
            guard !pendingTools.isEmpty, let gid = pendingGroupId else { return }
            blocks.append(.toolGroup(id: gid, tools: pendingTools))
            pendingTools = []
            pendingGroupId = nil
        }

        for entry in entries {
            if case .tool(let tool) = entry.kind {
                if pendingGroupId == nil {
                    pendingGroupId = "toolgrp-\(entry.id)"
                }
                pendingTools.append(tool)
            } else {
                flushPendingTools()
                blocks.append(.entry(entry))
            }
        }
        flushPendingTools()
        return blocks
    }
}

// MARK: - User Input Turn Markers (Navigation Assist)

struct UserTurnMarker: Identifiable, Equatable {
    let id: String
    let index: Int
    let preview: String
    let timestamp: Date
}

enum UserTurnMarkerBuilder {
    static func build(from entries: [ChatEntry]) -> [UserTurnMarker] {
        var markers: [UserTurnMarker] = []
        var turnNum = 0
        for entry in entries {
            guard case .user(_, let attachments) = entry.kind else { continue }
            turnNum += 1
            let cleaned = entry.text
                .replacingOccurrences(of: "\n", with: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let preview: String
            if !cleaned.isEmpty {
                preview = cleaned.count > 72 ? String(cleaned.prefix(72)) + "…" : cleaned
            } else if !attachments.isEmpty {
                preview = "Attached: " + attachments.joined(separator: ", ")
            } else {
                preview = "Prompt #\(turnNum)"
            }
            markers.append(UserTurnMarker(
                id: entry.id,
                index: turnNum,
                preview: preview,
                timestamp: entry.timestamp
            ))
        }
        return markers
    }
}

private struct UserTurnInlineMarkerView: View {
    let turnIndex: Int
    let timestamp: Date

    var body: some View {
        HStack(spacing: 8) {
            Rectangle()
                .fill(Color.primary.opacity(0.08))
                .frame(height: 0.75)

            HStack(spacing: 5) {
                Circle()
                    .fill(Color.accentColor.opacity(0.8))
                    .frame(width: 5, height: 5)
                Text("Prompt #\(turnIndex)")
                    .font(AnvilFont.badge)
                    .foregroundStyle(Color.secondary)
                Text("•")
                    .font(AnvilFont.badge)
                    .foregroundStyle(Color.secondary.opacity(0.55))
                Text(ChatTimestampFormatter.compact(timestamp))
                    .font(AnvilFont.tabularSmall)
                    .foregroundStyle(Color.secondary)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 2.5)
            .background(Color.primary.opacity(0.04))
            .clipShape(Capsule(style: .continuous))
            .help("User input received \(ChatTimestampFormatter.detailed(timestamp))")

            Rectangle()
                .fill(Color.primary.opacity(0.08))
                .frame(height: 0.75)
        }
        .padding(.top, turnIndex == 1 ? 0 : 6)
        .padding(.bottom, 2)
    }
}

/// Floating trailing-edge vertical tick rail (Antigravity-style turn navigator).
/// Shows one crisp marker tick per user request; hovering reveals a Liquid Glass
/// preview with prompt number, received timestamp, and snippet; clicking jumps straight there.
private struct UserTurnNavigatorRail: View {
    let markers: [UserTurnMarker]
    @Binding var activeMarkerId: String?
    let onJumpTo: (UserTurnMarker) -> Void

    @State private var hoveredMarkerId: String? = nil
    @State private var isRailHovered: Bool = false

    private var activeIndex: Int {
        if let activeId = activeMarkerId,
           let idx = markers.firstIndex(where: { $0.id == activeId }) {
            return idx
        }
        return max(0, markers.count - 1)
    }

    private var hoveredMarker: UserTurnMarker? {
        guard let id = hoveredMarkerId else { return nil }
        return markers.first(where: { $0.id == id })
    }

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            // Floating Liquid Glass hover preview card
            if let hovered = hoveredMarker {
                AnvilGlassSegment(cornerRadius: 10, elevated: true) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text("#\(hovered.index)")
                                .font(AnvilFont.badge)
                                .foregroundStyle(Color.accentColor)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(Color.accentColor.opacity(0.14))
                                .clipShape(Capsule(style: .continuous))

                            Text(ChatTimestampFormatter.compact(hovered.timestamp))
                                .font(AnvilFont.tabularSmall)
                                .foregroundStyle(Color.secondary)

                            Spacer(minLength: 4)
                        }

                        Text(hovered.preview)
                            .font(AnvilFont.secondaryUI)
                            .foregroundStyle(Color(nsColor: .labelColor))
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                }
                .frame(width: 230)
                .fixedSize(horizontal: false, vertical: true)
                .allowsHitTesting(false)
                .transition(.opacity.combined(with: .move(edge: .trailing)))
            }

            // Compact vertical tick strip + prev/next jump buttons
            VStack(spacing: 4) {
                if markers.count > 1 {
                    Button {
                        let prevIdx = max(0, activeIndex - 1)
                        onJumpTo(markers[prevIdx])
                    } label: {
                        Image(systemName: "chevron.up")
                            .font(.system(size: 8.5, weight: .bold))
                            .foregroundStyle(activeIndex > 0 ? Color.secondary : Color.secondary.opacity(0.28))
                            .frame(width: 18, height: 16)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(activeIndex <= 0)
                    .help("Jump to previous user prompt")
                }

                ScrollView(.vertical, showsIndicators: false) {
                    VStack(spacing: 6) {
                        ForEach(markers) { marker in
                            let isHovered = hoveredMarkerId == marker.id
                            let isActive = activeMarkerId == marker.id
                            Button {
                                onJumpTo(marker)
                            } label: {
                                HStack(spacing: 0) {
                                    Spacer(minLength: 0)
                                    Capsule(style: .continuous)
                                        .fill(
                                            isHovered || isActive
                                                ? Color.accentColor
                                                : Color.secondary.opacity(isRailHovered ? 0.55 : 0.34)
                                        )
                                        .frame(
                                            width: isHovered ? 16 : (isActive ? 13 : 9),
                                            height: isHovered ? 4 : 3
                                        )
                                        .animation(.easeInOut(duration: 0.14), value: isHovered)
                                        .animation(.easeInOut(duration: 0.14), value: isActive)
                                }
                                .frame(width: 18, height: 10)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .onHover { hovering in
                                withAnimation(.easeOut(duration: 0.12)) {
                                    hoveredMarkerId = hovering ? marker.id : (hoveredMarkerId == marker.id ? nil : hoveredMarkerId)
                                }
                            }
                        }
                    }
                    .padding(.vertical, 3)
                }
                .frame(maxHeight: 240)
                .fixedSize(horizontal: true, vertical: true)

                if markers.count > 1 {
                    Button {
                        let nextIdx = min(markers.count - 1, activeIndex + 1)
                        onJumpTo(markers[nextIdx])
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8.5, weight: .bold))
                            .foregroundStyle(activeIndex < markers.count - 1 ? Color.secondary : Color.secondary.opacity(0.28))
                            .frame(width: 18, height: 16)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(activeIndex >= markers.count - 1)
                    .help("Jump to next user prompt")
                }
            }
            .padding(.horizontal, 3)
            .padding(.vertical, 5)
            .background(
                Capsule(style: .continuous)
                    .fill(Color.primary.opacity(isRailHovered ? 0.06 : 0.025))
            )
            .overlay(
                Capsule(style: .continuous)
                    .stroke(Color.primary.opacity(isRailHovered ? 0.12 : 0.05), lineWidth: 0.75)
            )
            .onHover { hovering in
                withAnimation(.easeInOut(duration: 0.14)) {
                    isRailHovered = hovering
                }
            }
        }
        .padding(.trailing, 6)
    }
}

// MARK: - Conversation Transcript Scroll View

struct TranscriptScrollView: View {
    @ObservedObject var client: AnvilClient
    let showThinking: Bool
    var scrollTargetEntryId: String? = nil
    var highlightedEntryId: String? = nil
    var onScrollTargetHandled: (() -> Void)? = nil

    @State private var localHighlightedEntryId: String? = nil
    @State private var activeMarkerId: String? = nil

    var body: some View {
        let blocks = TranscriptBlockBuilder.build(from: client.entries)
        let userMarkers = UserTurnMarkerBuilder.build(from: client.entries)
        let turnIndexByEntryId = Dictionary(uniqueKeysWithValues: userMarkers.map { ($0.id, $0.index) })
        let lastBlockId = blocks.last?.id
        let effectiveHighlightId = highlightedEntryId ?? localHighlightedEntryId

        ScrollViewReader { proxy in
            ZStack(alignment: .trailing) {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        if client.entries.isEmpty && !client.isBusy {
                            EmptyStateView(client: client) { quick in
                                client.sendUserInput(quick)
                            }
                        }

                        ForEach(blocks) { block in
                            switch block {
                            case .entry(let entry):
                                VStack(alignment: .leading, spacing: 4) {
                                    if let turnIndex = turnIndexByEntryId[entry.id] {
                                        UserTurnInlineMarkerView(
                                            turnIndex: turnIndex,
                                            timestamp: entry.timestamp
                                        )
                                    }

                                    EntryRowView(
                                        entry: entry,
                                        showThinking: showThinking,
                                        canRewind: client.isConnected && !client.isBusy,
                                        onRewind: { includeMessage, restoreFiles in
                                            client.rewindToMessage(
                                                entry.id,
                                                includeMessage: includeMessage,
                                                restoreFiles: restoreFiles
                                            )
                                        }
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                                            .stroke(
                                                effectiveHighlightId == entry.id ? Color.accentColor : Color.clear,
                                                lineWidth: 2
                                            )
                                            .animation(.easeInOut(duration: 0.25), value: effectiveHighlightId)
                                    )
                                }
                                .id(block.id)
                            case .toolGroup(_, let tools):
                                ActivityGroupCardView(tools: tools)
                                    .id(block.id)
                            }
                        }

                        if client.isBusy {
                            LiveStreamView(
                                streamState: client.streamState,
                                showThinking: showThinking,
                                onTextDelta: {
                                    proxy.scrollTo("live-stream", anchor: .bottom)
                                }
                            )
                            .id("live-stream")
                        }

                        if let permReq = client.pendingPermission {
                            InlinePermissionCardView(request: permReq, client: client)
                                .id("inline-permission")
                        }
                    }
                    .padding(.leading, 16)
                    .padding(.vertical, 16)
                    .padding(.trailing, userMarkers.isEmpty ? 16 : 32)
                }

                if !userMarkers.isEmpty {
                    UserTurnNavigatorRail(
                        markers: userMarkers,
                        activeMarkerId: $activeMarkerId,
                        onJumpTo: { marker in
                            activeMarkerId = marker.id
                            localHighlightedEntryId = marker.id
                            withAnimation(.easeInOut(duration: 0.22)) {
                                proxy.scrollTo(marker.id, anchor: .top)
                            }
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                                if localHighlightedEntryId == marker.id {
                                    localHighlightedEntryId = nil
                                }
                            }
                        }
                    )
                }
            }
            .onChange(of: client.sessionId) { _, _ in
                activeMarkerId = userMarkers.last?.id
                // Snap immediately to bottom on session switch without animation overhead
                if let target = lastBlockId {
                    proxy.scrollTo(target, anchor: .bottom)
                }
            }
            .onChange(of: lastBlockId) { _, newLast in
                activeMarkerId = userMarkers.last?.id
                if let target = newLast {
                    proxy.scrollTo(target, anchor: .bottom)
                }
            }
            .onChange(of: client.pendingPermission?.id) { _, newId in
                if newId != nil {
                    withAnimation(.easeOut(duration: 0.15)) {
                        proxy.scrollTo("inline-permission", anchor: .bottom)
                    }
                }
            }
            .onChange(of: scrollTargetEntryId) { _, targetId in
                guard let targetId, !targetId.isEmpty else { return }
                if turnIndexByEntryId[targetId] != nil {
                    activeMarkerId = targetId
                }
                withAnimation(.easeInOut(duration: 0.22)) {
                    proxy.scrollTo(targetId, anchor: .center)
                }
                onScrollTargetHandled?()
            }
        }
    }
}

// MARK: - Toolbar Context Popover

struct ContextPopoverView: View {
    @ObservedObject var client: AnvilClient
    @Binding var isPresented: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Context Window", systemImage: "gauge.medium")
                    .font(.headline)
                Spacer()
                Text("\(client.contextStats.percentUsed)%")
                    .font(.callout.monospaced().bold())
                    .foregroundStyle(client.contextStats.percentUsed > 80 ? Color.orange : Color.accentColor)
            }

            ProgressView(value: Double(client.contextStats.percentUsed), total: 100)
                .tint(client.contextStats.percentUsed > 80 ? .orange : .accentColor)

            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("Estimated used").foregroundStyle(.secondary)
                    Spacer()
                    Text("\(client.contextStats.totalEstimatedTokens / 1000)k / \(client.contextStats.contextWindow / 1000)k")
                        .monospaced()
                }
                HStack {
                    Text("System prompt").foregroundStyle(.secondary)
                    Spacer()
                    Text("\(client.contextStats.systemPromptTokens) tok").monospaced()
                }
                HStack {
                    Text("Active tools (\(client.contextStats.toolSchemasCount))").foregroundStyle(.secondary)
                    Spacer()
                    Text("\(client.contextStats.toolSchemasTokens) tok").monospaced()
                }
            }
            .font(.caption)

            if let last = client.latencySummary.last {
                Divider()
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Label("Last Turn Latency", systemImage: "timer")
                            .font(.caption.weight(.semibold))
                        Spacer()
                        Text(TurnLatencyStats.formatMs(last.totalMs))
                            .font(.caption.monospaced().bold())
                    }
                    HStack {
                        Text("Preflight / HTTP").foregroundStyle(.secondary)
                        Spacer()
                        Text("\(TurnLatencyStats.formatMs(last.preflightMs)) / \(TurnLatencyStats.formatMs(last.httpHeadersMs))")
                            .monospaced()
                    }
                    HStack {
                        Text("TTFT / First Text").foregroundStyle(.secondary)
                        Spacer()
                        Text("\(TurnLatencyStats.formatMs(last.ttftMs)) / \(TurnLatencyStats.formatMs(last.firstTextMs))")
                            .monospaced()
                    }
                    if client.latencySummary.count > 1 {
                        HStack {
                            Text("Session TTFT (avg / p95)").foregroundStyle(.secondary)
                            Spacer()
                            Text("\(TurnLatencyStats.formatMs(client.latencySummary.avgTtftMs)) / \(TurnLatencyStats.formatMs(client.latencySummary.p95TtftMs))")
                                .monospaced()
                        }
                    }
                }
                .font(.caption)
            }

            Divider()

            HStack {
                Button("/context") {
                    isPresented = false
                    client.sendUserInput("/context")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!client.isConnected)

                Button("/latency") {
                    isPresented = false
                    client.sendUserInput("/latency")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!client.isConnected)

                Spacer()

                Button("Compact") {
                    isPresented = false
                    client.sendUserInput("/compact")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!client.isConnected || client.isBusy)
            }
        }
        .padding(14)
        .frame(width: 270)
    }
}

// MARK: - Markdown Fenced Block Parser & Copyable Rendering

enum MarkdownSegment: Equatable {
    case prose(String)
    case codeBlock(language: String?, code: String)
}

enum MarkdownSegmentParser {
    /// Splits assistant Markdown into prose and fenced code/markdown blocks (```` ``` ```` or `~~~`)
    /// so every fenced block gets a dedicated Copy button while prose keeps full inline Markdown styling.
    static func parse(_ input: String) -> [MarkdownSegment] {
        guard !input.isEmpty else { return [] }
        let lines = input.components(separatedBy: "\n")
        var segments: [MarkdownSegment] = []
        var proseLines: [String] = []
        var codeLines: [String] = []
        var activeFenceChar: Character? = nil
        var activeFenceLen: Int = 0
        var activeLanguage: String? = nil

        func flushProse() {
            guard !proseLines.isEmpty else { return }
            let joined = proseLines.joined(separator: "\n")
            if !joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                segments.append(.prose(joined))
            }
            proseLines.removeAll()
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let fenceChar = activeFenceChar {
                // Closing fence: at least `activeFenceLen` of `fenceChar` and nothing else
                let fenceCount = trimmed.prefix(while: { $0 == fenceChar }).count
                if fenceCount >= activeFenceLen && trimmed.dropFirst(fenceCount).trimmingCharacters(in: .whitespaces).isEmpty {
                    segments.append(.codeBlock(language: activeLanguage, code: codeLines.joined(separator: "\n")))
                    codeLines.removeAll()
                    activeFenceChar = nil
                    activeFenceLen = 0
                    activeLanguage = nil
                } else {
                    codeLines.append(line)
                }
            } else {
                let firstChar = trimmed.first
                if firstChar == "`" || firstChar == "~" {
                    let count = trimmed.prefix(while: { $0 == firstChar }).count
                    if count >= 3 {
                        let info = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
                        // For backtick fences, info string cannot contain backticks (CommonMark)
                        if firstChar == "~" || !info.contains("`") {
                            flushProse()
                            activeFenceChar = firstChar
                            activeFenceLen = count
                            let langToken = info.split(whereSeparator: { $0.isWhitespace }).first.map(String.init)
                            activeLanguage = (langToken?.isEmpty == false) ? langToken : nil
                            continue
                        }
                    }
                }
                proseLines.append(line)
            }
        }

        if activeFenceChar != nil {
            segments.append(.codeBlock(language: activeLanguage, code: codeLines.joined(separator: "\n")))
        } else {
            flushProse()
        }
        return segments
    }
}

private struct CopyIconButton: View {
    let textToCopy: String
    var label: String? = nil
    var tooltip: String = "Copy to clipboard"

    @State private var copied: Bool = false

    var body: some View {
        Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(textToCopy, forType: .string)
            copied = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                copied = false
            }
        } label: {
            HStack(spacing: 3) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .font(.system(size: 10, weight: .medium))
                if let label {
                    Text(copied ? "Copied" : label)
                        .font(.caption2)
                } else if copied {
                    Text("Copied")
                        .font(.caption2)
                }
            }
            .foregroundStyle(copied ? Color.green : Color.secondary)
            .padding(.horizontal, 5)
            .padding(.vertical, 3)
            .background(Color.primary.opacity(copied ? 0.08 : 0.04))
            .clipShape(RoundedRectangle(cornerRadius: 5))
        }
        .buttonStyle(.plain)
        .help(copied ? "Copied!" : tooltip)
    }
}

private struct MarkdownCodeBlockView: View {
    let language: String?
    let code: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text((language?.isEmpty == false ? language! : "text").lowercased())
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Color.secondary)
                Spacer()
                CopyIconButton(
                    textToCopy: code,
                    label: "Copy",
                    tooltip: "Copy block"
                )
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(Color.primary.opacity(0.05))

            Divider()

            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(size: 12, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
            }
        }
        .background(Color(nsColor: .textBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 7))
        .overlay(
            RoundedRectangle(cornerRadius: 7)
                .stroke(Color.secondary.opacity(0.22), lineWidth: 1)
        )
    }
}

private struct MarkdownContentView: View {
    let text: String

    var body: some View {
        let segments = MarkdownSegmentParser.parse(text)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                switch segment {
                case .prose(let prose):
                    Text(MarkdownRenderCache.rendered(prose))
                        .font(AnvilFont.prose)
                        .lineSpacing(AnvilFont.proseLineSpacing)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                case .codeBlock(let lang, let code):
                    MarkdownCodeBlockView(language: lang, code: code)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Cached Markdown Rendering (avoids re-parsing Markdown on every session switch & scroll)

@MainActor
private enum MarkdownRenderCache {
    private static var cache: [String: AttributedString] = [:]
    private static var order: [String] = []
    private static let maxEntries = 200

    static func rendered(_ markdown: String) -> AttributedString {
        if let hit = cache[markdown] {
            return hit
        }
        let parsed: AttributedString
        if let md = try? AttributedString(
            markdown: markdown,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) {
            parsed = md
        } else {
            parsed = AttributedString(markdown)
        }
        cache[markdown] = parsed
        order.append(markdown)
        if order.count > maxEntries {
            let evicted = order.removeFirst()
            cache.removeValue(forKey: evicted)
        }
        return parsed
    }
}

// MARK: - Conversation Entries

enum ChatTimestampFormatter {
    static func compact(
        _ date: Date,
        now: Date = Date(),
        calendar: Calendar = .current,
        locale: Locale = .current
    ) -> String {
        if calendar.isDate(date, inSameDayAs: now) {
            return date.formatted(
                Date.FormatStyle(
                    date: .omitted,
                    time: .shortened,
                    locale: locale,
                    calendar: calendar,
                    timeZone: calendar.timeZone
                )
            )
        }
        return date.formatted(
            Date.FormatStyle(
                locale: locale,
                calendar: calendar,
                timeZone: calendar.timeZone
            )
            .month(.abbreviated)
            .day()
            .hour()
            .minute()
        )
    }

    static func detailed(
        _ date: Date,
        calendar: Calendar = .current,
        locale: Locale = .current
    ) -> String {
        date.formatted(
            Date.FormatStyle(
                date: .abbreviated,
                time: .standard,
                locale: locale,
                calendar: calendar,
                timeZone: calendar.timeZone
            )
        )
    }
}

struct EntryRowView: View {
    let entry: ChatEntry
    let showThinking: Bool
    var canRewind: Bool = false
    var onRewind: ((_ includeMessage: Bool, _ restoreFiles: Bool) -> Void)? = nil

    @State private var isHovered: Bool = false

    @ViewBuilder
    private var hoverTimestampLabel: some View {
        Text(ChatTimestampFormatter.compact(entry.timestamp))
            .font(.caption2.monospacedDigit())
            .foregroundStyle(Color.secondary)
            .opacity(isHovered ? 1.0 : 0.0)
            .animation(.easeInOut(duration: 0.14), value: isHovered)
            .help(ChatTimestampFormatter.detailed(entry.timestamp))
    }

    @ViewBuilder
    private func messageActionBar(isUser: Bool) -> some View {
        HStack(spacing: 6) {
            hoverTimestampLabel

            HStack(spacing: 4) {
                if !entry.text.isEmpty {
                    CopyIconButton(
                        textToCopy: entry.text,
                        tooltip: isUser ? "Copy message" : "Copy full Markdown response"
                    )
                }

                if let onRewind {
                    Menu {
                        Button {
                            onRewind(!isUser, false)
                        } label: {
                            Label(
                                isUser ? "Rewind to this prompt (edit & resend)" : "Rewind conversation to here",
                                systemImage: "arrow.uturn.backward"
                            )
                        }
                        Button {
                            onRewind(!isUser, true)
                        } label: {
                            Label("Rewind conversation & restore edited files", systemImage: "clock.arrow.circlepath")
                        }
                    } label: {
                        Image(systemName: "arrow.uturn.backward")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(canRewind ? Color.secondary : Color.secondary.opacity(0.35))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 3)
                            .background(Color.primary.opacity(0.04))
                            .clipShape(RoundedRectangle(cornerRadius: 5))
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .disabled(!canRewind)
                    .help(isUser ? "Rewind to this prompt" : "Rewind conversation to this response")
                }
            }
            .opacity(isHovered ? 1.0 : 0.45)
            .animation(.easeInOut(duration: 0.14), value: isHovered)
        }
    }

    var body: some View {
        switch entry.kind {
        case .user(let agent, let attachments):
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text("You").font(.caption).bold().foregroundStyle(.blue)
                    Text(agent.uppercased())
                        .font(.caption2)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.blue.opacity(0.15))
                        .clipShape(Capsule())
                    Spacer()
                    messageActionBar(isUser: true)
                }
                if !attachments.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(Array(attachments.enumerated()), id: \.offset) { _, name in
                                HStack(spacing: 4) {
                                    Image(systemName: "paperclip")
                                        .font(.caption2)
                                    Text(name)
                                        .font(.caption2.monospaced())
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 6)
                                .padding(.vertical, 3)
                                .background(Color.blue.opacity(0.12))
                                .clipShape(Capsule())
                            }
                        }
                    }
                }
                if !entry.text.isEmpty {
                    Text(entry.text)
                        .font(AnvilFont.prose)
                        .lineSpacing(AnvilFont.proseLineSpacing)
                        .textSelection(.enabled)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.accentColor.opacity(0.08))
            .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .stroke(Color.accentColor.opacity(0.16), lineWidth: 0.75)
            )
            .onHover { hovering in isHovered = hovering }

        case .assistant(let model, let thinking):
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Image(systemName: "hammer.fill").foregroundStyle(.green)
                    Text("Anvil").font(.caption).bold().foregroundStyle(.green)
                    if let model {
                        Text(model).font(.caption2).foregroundStyle(.secondary)
                    }
                    Spacer()
                    messageActionBar(isUser: false)
                }
                if showThinking, let thinking, !thinking.isEmpty {
                    CollapsibleThinkingBox(
                        title: "Reasoning",
                        thinking: thinking,
                        isLive: false,
                        defaultExpanded: false,
                        maxScrollHeight: 160
                    )
                }
                if !entry.text.isEmpty {
                    MarkdownContentView(text: entry.text)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.primary.opacity(0.035))
            .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .stroke(Color.primary.opacity(0.07), lineWidth: 0.75)
            )
            .onHover { hovering in isHovered = hovering }

        case .tool(let tool):
            ToolCardView(tool: tool)

        case .notice(let level):
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: level == "error" ? "xmark.circle.fill" : (level == "warn" ? "exclamationmark.triangle.fill" : "info.circle"))
                    .foregroundStyle(level == "error" ? Color.red : (level == "warn" ? Color.orange : Color.secondary))
                Text(entry.text)
                    .font(AnvilFont.secondaryUI)
                    .lineSpacing(2)
                    .textSelection(.enabled)
                    .foregroundStyle(level == "error" ? Color.red : Color(nsColor: .labelColor))
                Spacer(minLength: 6)
                HStack(spacing: 6) {
                    hoverTimestampLabel
                    if !entry.text.isEmpty {
                        CopyIconButton(
                            textToCopy: entry.text,
                            tooltip: "Copy notice"
                        )
                        .opacity(isHovered ? 1.0 : 0.45)
                        .animation(.easeInOut(duration: 0.14), value: isHovered)
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.secondary.opacity(0.08))
            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
            .onHover { hovering in isHovered = hovering }
        }
    }
}

// MARK: - Collapsible Fixed-Height Thinking & Tool Activity Containers

struct CollapsibleThinkingBox: View {
    let title: String
    let thinking: String
    let isLive: Bool
    let defaultExpanded: Bool
    let maxScrollHeight: CGFloat

    @State private var isExpanded: Bool

    init(
        title: String,
        thinking: String,
        isLive: Bool,
        defaultExpanded: Bool,
        maxScrollHeight: CGFloat
    ) {
        self.title = title
        self.thinking = thinking
        self.isLive = isLive
        self.defaultExpanded = defaultExpanded
        self.maxScrollHeight = maxScrollHeight
        self._isExpanded = State(initialValue: defaultExpanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Color.secondary)
                        .frame(width: 10)
                    Image(systemName: "brain.head.profile")
                        .font(.caption2)
                        .foregroundStyle(isLive ? Color.cyan : Color.secondary)
                    Text(title)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Color.secondary)
                    Text("• \(thinking.count.formatted()) chars")
                        .font(.caption2.monospaced())
                        .foregroundStyle(Color.secondary.opacity(0.75))
                    Spacer()
                    if isExpanded {
                        Button {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(thinking, forType: .string)
                        } label: {
                            Image(systemName: "doc.on.doc")
                                .font(.caption2)
                                .foregroundStyle(Color.secondary)
                        }
                        .buttonStyle(.plain)
                        .help("Copy reasoning text")
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().opacity(0.5)
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 0) {
                            Text(thinking)
                                .font(AnvilFont.secondaryUI)
                                .lineSpacing(3)
                                .foregroundStyle(Color.secondary)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Color.clear
                                .frame(height: 1)
                                .id("thinking-bottom")
                        }
                        .padding(8)
                    }
                    .frame(maxHeight: maxScrollHeight)
                    .onChange(of: thinking.count) { _, _ in
                        if isLive {
                            proxy.scrollTo("thinking-bottom", anchor: .bottom)
                        }
                    }
                }
            }
        }
        .background(Color.secondary.opacity(0.07))
        .clipShape(RoundedRectangle(cornerRadius: 7))
        .overlay(
            RoundedRectangle(cornerRadius: 7)
                .stroke(Color.secondary.opacity(0.18), lineWidth: 1)
        )
    }
}

/// Folds a consecutive run of tool/command executions into a single compact, collapsible card
/// with a fixed-height internal scroll container so chat history stays compact.
struct ActivityGroupCardView: View {
    let tools: [ToolExecution]
    @State private var isExpanded: Bool = false

    private var hasError: Bool {
        tools.contains(where: { $0.status == "error" })
    }

    private var hasDenied: Bool {
        tools.contains(where: { $0.status == "denied" })
    }

    private var statusColor: Color {
        if hasError { return .red }
        if hasDenied { return .orange }
        return .green
    }

    private var totalDurationMs: Int {
        tools.compactMap(\.durationMs).reduce(0, +)
    }

    private var summaryTitle: String {
        if tools.count == 1, let only = tools.first {
            let trimmedTarget = only.target.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedTarget.isEmpty {
                return only.name
            }
            return "\(only.name)  \(trimmedTarget)"
        }
        var counts: [(String, Int)] = []
        for tool in tools {
            if let idx = counts.firstIndex(where: { $0.0 == tool.name }) {
                counts[idx].1 += 1
            } else {
                counts.append((tool.name, 1))
            }
        }
        let breakdown = counts
            .prefix(4)
            .map { $0.1 > 1 ? "\($0.1) \($0.0)" : $0.0 }
            .joined(separator: " • ")
        return "Ran \(tools.count) steps — \(breakdown)"
    }

    private var groupIcon: String {
        if tools.count == 1, let only = tools.first {
            return toolSymbol(for: only.name)
        }
        return tools.contains(where: { $0.name == "bash" }) ? "terminal" : "wrench.and.screwdriver"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Color.secondary)
                        .frame(width: 10)
                    Image(systemName: hasError ? "xmark.circle.fill" : (hasDenied ? "nosign" : "checkmark.circle.fill"))
                        .font(.caption)
                        .foregroundStyle(statusColor)
                    Image(systemName: groupIcon)
                        .font(.caption2)
                        .foregroundStyle(Color.secondary)
                    Text(summaryTitle)
                        .font(AnvilFont.secondaryUIMedium)
                        .foregroundStyle(Color(nsColor: .labelColor).opacity(0.9))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 6)
                    if totalDurationMs > 0 {
                        Text(TurnLatencyStats.formatMs(totalDurationMs))
                            .font(AnvilFont.tabularCaption)
                            .foregroundStyle(Color.secondary)
                    }
                    Text(isExpanded ? "Hide" : "Details")
                        .font(.caption2)
                        .foregroundStyle(Color.accentColor)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().opacity(0.6)
                if tools.count == 1, let only = tools.first {
                    ToolExecutionBodyView(tool: only, maxHeight: 200)
                        .padding(8)
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(tools) { tool in
                                ToolCardView(tool: tool, startExpanded: false)
                            }
                        }
                        .padding(8)
                    }
                    .frame(maxHeight: 260)
                }
            }
        }
        .background(Color(nsColor: .textBackgroundColor).opacity(0.55))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(statusColor.opacity(0.28), lineWidth: 1)
        )
    }
}

private func toolSymbol(for name: String) -> String {
    switch name {
    case "bash": return "terminal"
    case "edit", "hash_edit", "write": return "doc.badge.gearshape"
    case "read", "grep", "glob", "ls": return "doc.text.magnifyingglass"
    case "web_search", "webfetch", "browser": return "globe"
    default: return "wrench"
    }
}

private struct ToolExecutionBodyView: View {
    let tool: ToolExecution
    let maxHeight: CGFloat

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !tool.target.isEmpty {
                HStack(spacing: 6) {
                    Text(tool.name == "bash" ? "$ \(tool.target)" : tool.target)
                        .font(.caption2.monospaced())
                        .foregroundStyle(Color.primary.opacity(0.85))
                        .textSelection(.enabled)
                        .lineLimit(2)
                    Spacer()
                    Button {
                        NSPasteboard.general.clearContents()
                        let payload = tool.diff ?? (tool.output.isEmpty ? tool.target : tool.output)
                        NSPasteboard.general.setString(payload, forType: .string)
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.caption2)
                            .foregroundStyle(Color.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("Copy output")
                }
            }

            if let diff = tool.diff, !diff.isEmpty {
                ScrollView([.vertical, .horizontal]) {
                    DiffBlockView(diff: diff, maxLines: 240)
                }
                .frame(maxHeight: maxHeight)
            } else if !tool.output.isEmpty {
                ScrollView {
                    Text(tool.output)
                        .font(.caption2.monospaced())
                        .foregroundStyle(tool.status == "error" ? Color.red : Color.secondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(6)
                }
                .frame(maxHeight: maxHeight)
                .background(Color.black.opacity(0.14))
                .clipShape(RoundedRectangle(cornerRadius: 6))
            } else {
                Text("(no output)")
                    .font(.caption2.monospaced())
                    .foregroundStyle(Color.secondary)
            }
        }
    }
}

struct ToolCardView: View {
    let tool: ToolExecution
    @State private var expanded: Bool

    init(tool: ToolExecution, startExpanded: Bool = false) {
        self.tool = tool
        self._expanded = State(initialValue: startExpanded || tool.status == "running")
    }

    var statusColor: Color {
        switch tool.status {
        case "done": return .green
        case "error": return .red
        case "denied": return .orange
        default: return .accentColor
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.easeInOut(duration: 0.14)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8, weight: .semibold))
                        .foregroundStyle(Color.secondary)
                        .frame(width: 9)
                    if tool.status == "running" {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: tool.status == "done" ? "checkmark.circle.fill" : (tool.status == "denied" ? "nosign" : "xmark.circle.fill"))
                            .font(.caption2)
                            .foregroundStyle(statusColor)
                    }
                    Image(systemName: toolSymbol(for: tool.name))
                        .font(.caption2)
                        .foregroundStyle(Color.secondary)
                    Text(tool.name)
                        .font(.caption.monospaced().bold())
                        .foregroundStyle(statusColor)
                    Text(tool.target)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer()
                    if let ms = tool.durationMs {
                        Text(TurnLatencyStats.formatMs(ms))
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                ToolExecutionBodyView(tool: tool, maxHeight: tool.status == "running" ? 130 : 180)
            }
        }
        .padding(8)
        .background(Color(nsColor: .textBackgroundColor).opacity(0.65))
        .overlay(
            RoundedRectangle(cornerRadius: 7)
                .stroke(statusColor.opacity(0.32), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 7))
    }
}

struct DiffBlockView: View {
    let diff: String
    let maxLines: Int

    var body: some View {
        let lines = Array(diff.components(separatedBy: .newlines).prefix(maxLines))
        VStack(alignment: .leading, spacing: 1) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(line)
                    .font(.caption2.monospaced())
                    .foregroundStyle(
                        line.hasPrefix("+") && !line.hasPrefix("+++") ? Color.green :
                        line.hasPrefix("-") && !line.hasPrefix("---") ? Color.red :
                        line.hasPrefix("@@") ? Color.cyan : Color.secondary
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(6)
        .background(Color.black.opacity(0.18))
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .textSelection(.enabled)
    }
}

/// Isolated streaming view that observes `LiveStreamState` directly so token deltas
/// only re-render this view rather than the full 3-column workspace.
struct LiveStreamView: View {
    let streamState: LiveStreamState
    let showThinking: Bool
    var onTextDelta: (() -> Void)? = nil

    private var statusLabel: String {
        if streamState.httpHeadersMs == nil && streamState.ttftMs == nil {
            return "Connecting to model API…"
        }
        if streamState.ttftMs == nil {
            return "Waiting for first token…"
        }
        if streamState.text.isEmpty && !streamState.thinking.isEmpty {
            return "Anvil is thinking…"
        }
        return "Anvil is working…"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                WorkingHourglassView(size: 16, sandColor: Color.accentColor, frameColor: Color.secondary)
                Text(statusLabel)
                    .font(AnvilFont.secondaryUIMedium)
                    .foregroundStyle(Color.accentColor)
                Spacer()
                TimelineView(.periodic(from: .now, by: 0.25)) { context in
                    let liveMs = streamState.turnStartedAt.map {
                        Int(max(0, context.date.timeIntervalSince($0)) * 1000)
                    } ?? streamState.elapsedMs
                    HStack(spacing: 6) {
                        if let http = streamState.httpHeadersMs {
                            Text("HTTP \(TurnLatencyStats.formatMs(http))")
                                .foregroundStyle(http > 2500 ? Color.orange : Color.secondary)
                        }
                        if let ttft = streamState.ttftMs {
                            Text("TTFT \(TurnLatencyStats.formatMs(ttft))")
                                .foregroundStyle(ttft > 3000 ? Color.orange : Color.secondary)
                        }
                        Text(TurnLatencyStats.formatMs(max(liveMs, streamState.elapsedMs)))
                            .foregroundStyle(Color.secondary)
                    }
                    .font(AnvilFont.tabularCaption)
                }
            }
            if showThinking, !streamState.thinking.isEmpty {
                CollapsibleThinkingBox(
                    title: "Live Reasoning",
                    thinking: streamState.thinking,
                    isLive: true,
                    defaultExpanded: true,
                    maxScrollHeight: 110
                )
            }
            if !streamState.text.isEmpty {
                Text(streamState.text)
                    .font(AnvilFont.prose)
                    .lineSpacing(AnvilFont.proseLineSpacing)
                    .textSelection(.enabled)
            }
            if !streamState.runningTools.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(streamState.runningTools) { tool in
                            ToolCardView(tool: tool, startExpanded: true)
                        }
                    }
                }
                .frame(maxHeight: 170)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.cyan.opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .onChange(of: streamState.text.count) { _, _ in
            onTextDelta?()
        }
    }
}

// MARK: - Live Task Plan Checklist (Pinned Above Composer)

struct TaskPlanCardView: View {
    let steps: [TaskStepItem]
    let isBusy: Bool
    let onDismiss: () -> Void
    @State private var isExpanded: Bool = true

    private var completedCount: Int {
        steps.filter { $0.status == "completed" }.count
    }

    private var activeStep: TaskStepItem? {
        steps.first(where: { $0.status == "in_progress" })
    }

    private var allFinished: Bool {
        !steps.isEmpty && steps.allSatisfy { $0.status == "completed" || $0.status == "cancelled" }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    withAnimation(.easeInOut(duration: 0.15)) {
                        isExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(Color.secondary)
                            .frame(width: 10)
                        Image(systemName: allFinished ? "checkmark.circle.fill" : "checklist")
                            .font(.caption)
                            .foregroundStyle(allFinished ? Color.green : Color.accentColor)
                        Text(allFinished ? "Plan Complete" : "Task Plan")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color.primary)
                        Text("\(completedCount)/\(steps.count)")
                            .font(.caption2.monospaced())
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background((allFinished ? Color.green : Color.accentColor).opacity(0.14))
                            .foregroundStyle(allFinished ? Color.green : Color.accentColor)
                            .clipShape(Capsule())
                        if !isExpanded, let active = activeStep {
                            Text("• \(active.content)")
                                .font(.caption)
                                .foregroundStyle(Color.secondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if allFinished {
                    Button {
                        onDismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2)
                            .foregroundStyle(Color.secondary)
                    }
                    .buttonStyle(.plain)
                    .help("Dismiss completed plan")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(Color(nsColor: .controlBackgroundColor))

            if isExpanded {
                Divider().opacity(0.5)
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(steps) { step in
                            HStack(alignment: .center, spacing: 7) {
                                switch step.status {
                                case "completed":
                                    Image(systemName: "checkmark.circle.fill")
                                        .font(.caption2)
                                        .foregroundStyle(Color.green)
                                case "in_progress":
                                    if isBusy {
                                        ProgressView()
                                            .controlSize(.mini)
                                            .scaleEffect(0.75)
                                            .frame(width: 12, height: 12)
                                    } else {
                                        Image(systemName: "circle.inset.filled")
                                            .font(.caption2)
                                            .foregroundStyle(Color.accentColor)
                                    }
                                case "cancelled":
                                    Image(systemName: "xmark.circle")
                                        .font(.caption2)
                                        .foregroundStyle(Color.secondary)
                                default:
                                    Image(systemName: "circle")
                                        .font(.caption2)
                                        .foregroundStyle(Color.secondary.opacity(0.65))
                                }

                                Text(step.content)
                                    .font(.caption)
                                    .fontWeight(step.status == "in_progress" ? .semibold : .regular)
                                    .foregroundStyle(
                                        step.status == "completed" || step.status == "cancelled"
                                            ? Color.secondary
                                            : Color.primary
                                    )
                                    .strikethrough(step.status == "completed" || step.status == "cancelled")
                                    .lineLimit(2)
                                Spacer(minLength: 4)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 2)
                        }
                    }
                    .padding(.vertical, 6)
                }
                .frame(maxHeight: 148)
            }
        }
        .background(Color.primary.opacity(0.02))
        .onChange(of: steps.count) { oldCount, newCount in
            if oldCount == 0 && newCount > 0 {
                isExpanded = true
            }
        }
    }
}

// MARK: - Bottom Statusline

private struct TokenRateBadge: View {
    let streamState: LiveStreamState

    var body: some View {
        if streamState.tokensPerSec > 0 {
            Text("~\(streamState.tokensPerSec) tok/s")
                .foregroundStyle(.secondary)
        }
    }
}

struct StatuslineBar: View {
    @ObservedObject var client: AnvilClient

    var body: some View {
        HStack(spacing: 12) {
            Text(client.workspacePath.replacingOccurrences(of: FileManager.default.homeDirectoryForCurrentUser.path, with: "~"))
                .foregroundStyle(.cyan)
                .lineLimit(1)
                .truncationMode(.middle)

            if let branch = client.gitBranch {
                Text("(\(branch))").foregroundStyle(.purple)
            }

            Spacer()

            Text("in:\(client.usageStats.inputTokens) out:\(client.usageStats.outputTokens)")
                .foregroundStyle(.secondary)

            Text("ctx:\(client.contextStats.percentUsed)%")
                .foregroundStyle(client.contextStats.percentUsed > 80 ? Color.orange : Color.secondary)

            if client.usageStats.costUsd > 0 {
                Text(String(format: "$%.4f", client.usageStats.costUsd))
                    .foregroundStyle(.secondary)
            }

            if let last = client.latencySummary.last {
                let ttftColor: Color = (last.ttftMs ?? 0) > 3000 ? .red : ((last.ttftMs ?? 0) > 1200 ? .orange : .green)
                Button {
                    client.sendUserInput("/latency")
                } label: {
                    HStack(spacing: 4) {
                        Text("ttft:\(TurnLatencyStats.formatMs(last.ttftMs))")
                            .foregroundStyle(ttftColor)
                        Text("•")
                            .foregroundStyle(Color.secondary.opacity(0.6))
                        Text(TurnLatencyStats.formatMs(last.totalMs))
                            .foregroundStyle(Color.secondary)
                    }
                }
                .buttonStyle(.plain)
                .help("Click to run /latency breakdown (Preflight: \(TurnLatencyStats.formatMs(last.preflightMs)), HTTP: \(TurnLatencyStats.formatMs(last.httpHeadersMs)), First Text: \(TurnLatencyStats.formatMs(last.firstTextMs)))")
            }

            TokenRateBadge(streamState: client.streamState)

            Text(client.nativeRustActive ? "rust" : "js")
                .foregroundStyle(client.nativeRustActive ? Color.green : Color.secondary)
                .bold()
        }
        .font(AnvilFont.tabularCaption)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(Color.primary.opacity(0.02))
    }
}

// MARK: - Inline Permission Card & Empty State

struct InlinePermissionCardView: View {
    let request: PermissionPrompt
    @ObservedObject var client: AnvilClient
    @State private var showArgs: Bool = true
    @State private var denyReason: String = ""
    @State private var showDenyNoteField: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "shield.lefthalf.filled")
                    .foregroundStyle(Color.orange)
                Text("Permission Required")
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(Color.orange)
                Text(request.tool)
                    .font(.caption.monospaced().weight(.semibold))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Color.orange.opacity(0.16))
                    .foregroundStyle(Color.orange)
                    .clipShape(Capsule())
                Spacer()
                Button(showArgs ? "Hide Args" : "Show Args") {
                    showArgs.toggle()
                }
                .buttonStyle(.borderless)
                .font(.caption2)
            }

            if !request.target.isEmpty {
                Text(request.target)
                    .font(.caption.monospaced())
                    .foregroundStyle(Color.primary)
                    .textSelection(.enabled)
                    .lineLimit(3)
            }

            if showArgs {
                ScrollView {
                    Text(request.argsPretty)
                        .font(.caption2.monospaced())
                        .foregroundStyle(Color.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .frame(maxHeight: 140)
                .padding(8)
                .background(Color(nsColor: .textBackgroundColor))
                .clipShape(RoundedRectangle(cornerRadius: 6))
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .stroke(Color.secondary.opacity(0.18), lineWidth: 1)
                )
            }

            if showDenyNoteField {
                HStack(spacing: 8) {
                    TextField("Optional note to Anvil (why you declined)…", text: $denyReason)
                        .textFieldStyle(.roundedBorder)
                        .font(.caption)
                        .onSubmit {
                            submitDeny()
                        }
                    Button("Send Deny", role: .destructive) {
                        submitDeny()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }

            HStack(spacing: 8) {
                Button("Deny", role: .destructive) {
                    submitDeny()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Button(showDenyNoteField ? "Hide Note" : "Deny w/ Note") {
                    showDenyNoteField.toggle()
                }
                .buttonStyle(.borderless)
                .font(.caption)
                .foregroundStyle(Color.secondary)

                Spacer()

                Button("Allow Always") {
                    client.respondPermission(allowed: true, scope: "always")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Persistently allow \(request.tool) across sessions in global settings")

                Button("Allow for Session") {
                    client.respondPermission(allowed: true, scope: "session")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Allow \(request.tool) for the remainder of this session")

                Button("Allow Once") {
                    client.respondPermission(allowed: true, scope: "once")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .help("Allow only this single tool invocation")
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .stroke(Color.orange.opacity(0.45), lineWidth: 1.2)
        )
    }

    private func submitDeny() {
        let note = denyReason.trimmingCharacters(in: .whitespacesAndNewlines)
        client.respondPermission(
            allowed: false,
            feedback: note.isEmpty ? "User denied in macOS app" : note
        )
    }
}

struct EmptyStateView: View {
    @ObservedObject var client: AnvilClient
    let onQuickCommand: (String) -> Void

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "hammer.circle.fill")
                .font(.system(size: 44))
                .foregroundStyle(.cyan)
            Text("Anvil — \(URL(fileURLWithPath: client.workspacePath).lastPathComponent)")
                .font(.title2.bold())
            Text("\(client.activeMode.uppercased()) • \(client.activeAgent.uppercased()) • \(client.activeModel) • Effort: \(client.effortLevel.label) • \(client.nativeRustActive ? "Rust native core" : "JS mode")")
                .font(.callout)
                .foregroundStyle(.secondary)
            HStack(spacing: 10) {
                Button("/status") { onQuickCommand("/status") }
                Button("/context") { onQuickCommand("/context") }
                Button("/tools") { onQuickCommand("/tools") }
                Button("/diff") { onQuickCommand("/diff") }
            }
            .buttonStyle(.bordered)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    }
}
