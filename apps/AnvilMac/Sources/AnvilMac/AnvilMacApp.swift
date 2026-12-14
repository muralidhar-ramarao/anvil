import Darwin
import SwiftUI

@main
struct AnvilMacApp: App {
    @StateObject private var client = AnvilClient()

    init() {
        // Prevent broken child stdio pipes from crashing the macOS app with SIGPIPE
        signal(SIGPIPE, SIG_IGN)
    }

    var body: some Scene {
        WindowGroup("Anvil") {
            ContentView(client: client)
                .frame(minWidth: 1120, minHeight: 660)
                .onDisappear {
                    client.disconnect()
                }
        }
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Session") {
                    client.switchSession(nil)
                }
                .keyboardShortcut("n", modifiers: .command)

                Button("Add Project Folder…") {
                    client.addProjectFolder()
                }
                .keyboardShortcut("o", modifiers: [.command, .shift])

                Button("Attach Files or Images…") {
                    client.attachFiles()
                }
                .keyboardShortcut("a", modifiers: [.command, .shift])
            }

            CommandMenu("Agent") {
                Button("Clear Screen") {
                    client.clearScreen()
                }
                .keyboardShortcut("k", modifiers: .command)

                Button("Compact Context") {
                    client.sendUserInput("/compact")
                }
                .keyboardShortcut("k", modifiers: [.command, .shift])

                Button("Inspect Context") {
                    client.sendUserInput("/context")
                }

                Divider()

                Button("Abort Active Run") {
                    client.abort()
                }
                .keyboardShortcut(".", modifiers: .command)

                Button("Reload MCP Servers") {
                    client.reloadMcp()
                }
                .keyboardShortcut("r", modifiers: [.command, .shift])
            }
        }
    }
}
