import SwiftUI

/// Sticky header pinned at the top of Glass Center so the active session title
/// stays visible even while scrolling long conversations.
/// Displays the animated emptying/auto-flipping hourglass ONLY while the session is working.
struct StickySessionHeaderView: View {
    @ObservedObject var client: AnvilClient

    private var currentSession: SessionItem? {
        client.sessions.first(where: { $0.id == client.sessionId })
    }

    private var sessionTitle: String {
        if let title = currentSession?.title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return title
        }
        return "New Session"
    }

    private var isActiveSessionWorking: Bool {
        client.isBusy || (!client.sessionId.isEmpty && client.runningSessionIds.contains(client.sessionId))
    }

    private var activeModelShortName: String {
        if let match = client.discoveredModels.first(where: { $0.id == client.activeModel }) {
            return match.name
        }
        return String(client.activeModel.split(separator: "/").last ?? Substring(client.activeModel))
    }

    var body: some View {
        HStack(spacing: 10) {
            if let parentId = currentSession?.parentSessionId, !parentId.isEmpty {
                Button {
                    client.switchSession(parentId)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 10, weight: .semibold))
                        Text("Parent")
                            .font(AnvilFont.captionUIMedium)
                    }
                    .foregroundStyle(Color.accentColor)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Color.accentColor.opacity(0.12))
                    .clipShape(Capsule(style: .continuous))
                }
                .buttonStyle(.plain)
                .help("Return to parent session")
            }

            Text(sessionTitle)
                .font(AnvilFont.sessionHeaderTitle)
                .foregroundStyle(Color(nsColor: .labelColor))
                .lineLimit(1)
                .truncationMode(.tail)

            if let agent = currentSession?.agent, currentSession?.isSubagent == true, !agent.isEmpty {
                Text("@\(agent)")
                    .font(AnvilFont.badge)
                    .foregroundStyle(Color.purple)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.purple.opacity(0.12))
                    .clipShape(Capsule(style: .continuous))
            }

            Spacer(minLength: 10)

            // Animated emptying & auto-flipping glass hourglass — shown ONLY while working
            if isActiveSessionWorking {
                HStack(spacing: 6) {
                    WorkingHourglassView(size: 15, sandColor: Color.accentColor, frameColor: Color.secondary)
                    Text(client.statusActivity ?? "Working…")
                        .font(AnvilFont.captionUIMedium)
                        .foregroundStyle(Color.accentColor)
                        .lineLimit(1)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Color.accentColor.opacity(0.11))
                .clipShape(Capsule(style: .continuous))
                .transition(.opacity.combined(with: .scale(scale: 0.9)))
            }

            // Compact active mode + model status pill
            HStack(spacing: 6) {
                Text(client.activeMode.uppercased())
                    .font(AnvilFont.badge)
                    .foregroundStyle(client.activeMode == "plan" ? Color.purple : Color.accentColor)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        (client.activeMode == "plan" ? Color.purple : Color.accentColor).opacity(0.12)
                    )
                    .clipShape(Capsule(style: .continuous))

                Text(activeModelShortName)
                    .font(AnvilFont.captionUI)
                    .foregroundStyle(Color.secondary)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .animation(.easeInOut(duration: 0.2), value: isActiveSessionWorking)
    }
}
