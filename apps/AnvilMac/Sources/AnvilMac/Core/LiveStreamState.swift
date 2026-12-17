import Foundation
import Observation

/// Fine-grained `@Observable` state isolated from `AnvilClient` so 60–100 Hz token streaming
/// only invalidates `LiveStreamView` and the statusline metrics badge instead of redrawing the whole window.
@MainActor
@Observable
final class LiveStreamState {
    var text: String = ""
    var thinking: String = ""
    var runningTools: [ToolExecution] = []
    var tokensPerSec: Int = 0
    var preflightMs: Int? = nil
    var httpHeadersMs: Int? = nil
    var ttftMs: Int? = nil
    var firstTextMs: Int? = nil
    var elapsedMs: Int = 0
    var turnStartedAt: Date? = nil

    func beginTurn() {
        text = ""
        thinking = ""
        runningTools = []
        tokensPerSec = 0
        preflightMs = nil
        httpHeadersMs = nil
        ttftMs = nil
        firstTextMs = nil
        elapsedMs = 0
        turnStartedAt = Date()
    }

    func reset() {
        text = ""
        thinking = ""
        runningTools = []
        tokensPerSec = 0
        preflightMs = nil
        httpHeadersMs = nil
        ttftMs = nil
        firstTextMs = nil
        elapsedMs = 0
        turnStartedAt = nil
    }
}
