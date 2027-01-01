import AppKit
import Darwin
import SwiftUI

private final class AnvilAppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        // Ensure bare `swift run` launches activate as a normal foreground macOS app with Dock icon & focus
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
    }
}

@main
struct AnvilMacApp: App {
    @NSApplicationDelegateAdaptor(AnvilAppDelegate.self) private var appDelegate
    @StateObject private var client = AnvilClient()

    init() {
        // Prevent broken child stdio pipes from crashing the macOS app with SIGPIPE
        signal(SIGPIPE, SIG_IGN)
    }

    var body: some Scene {
        WindowGroup("Anvil") {
            ContentView(client: client)
                .frame(minWidth: 1120, minHeight: 680)
                .onDisappear {
                    client.disconnect()
                }
        }
        .windowStyle(.hiddenTitleBar)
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

            CommandMenu("View") {
                Button("Toggle Projects & Sessions Sidebar") {
                    NotificationCenter.default.post(name: .anvilToggleLeftGlass, object: nil)
                }
                .keyboardShortcut("b", modifiers: .command)

                Button("Search Sessions, Files & Commands…") {
                    NotificationCenter.default.post(name: .anvilFocusTopSearch, object: nil)
                }
                .keyboardShortcut("k", modifiers: .command)

                Button("Toggle Integrated Terminal") {
                    NotificationCenter.default.post(name: .anvilToggleTerminal, object: nil)
                }
                .keyboardShortcut("`", modifiers: .control)

                Button(client.rightPanelVisible ? "Hide Right Panel" : "Show Right Panel") {
                    client.toggleRightPanel()
                }
                .keyboardShortcut("i", modifiers: [.command, .option])

                Divider()

                Button("File Explorer") {
                    client.openRightPanel(.files)
                }
                .keyboardShortcut("1", modifiers: [.command, .option])

                Button("MCP Servers Panel") {
                    client.openRightPanel(.mcp)
                }
                .keyboardShortcut("2", modifiers: [.command, .option])

                Button("Browser Panel") {
                    client.openRightPanel(.browser)
                }
                .keyboardShortcut("3", modifiers: [.command, .option])
            }

            CommandMenu("Agent") {
                Button("Clear Screen") {
                    client.clearScreen()
                }
                .keyboardShortcut("k", modifiers: [.command, .option])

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

        Settings {
            SettingsWindowView(client: client)
        }
    }
}
