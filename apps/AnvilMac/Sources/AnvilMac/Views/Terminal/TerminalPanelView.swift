import AppKit
import SwiftTerm
import SwiftUI

// MARK: - Single Interactive PTY Tab

@MainActor
final class TerminalTabSession: ObservableObject, Identifiable, LocalProcessTerminalViewDelegate {
    let id: String
    let initialCwd: String
    @Published var title: String
    @Published var customTitle: String? = nil
    @Published var currentDirectory: String
    @Published var isRunning: Bool = false
    @Published var exitCode: Int32? = nil

    private var _terminalView: LocalProcessTerminalView?
    private var hasStartedProcess: Bool = false

    init(id: String = UUID().uuidString, cwd: String, title: String? = nil) {
        self.id = id
        self.initialCwd = cwd
        self.currentDirectory = cwd
        let shellName = URL(fileURLWithPath: Self.defaultShellPath()).lastPathComponent
        self.title = title ?? shellName
    }

    var displayTitle: String {
        if let custom = customTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !custom.isEmpty {
            return custom
        }
        return title
    }

    var terminalView: LocalProcessTerminalView {
        if let existing = _terminalView {
            return existing
        }
        let tv = LocalProcessTerminalView(frame: NSRect(x: 0, y: 0, width: 640, height: 220))
        tv.font = NSFont.monospacedSystemFont(ofSize: 12.5, weight: .regular)
        tv.processDelegate = self
        tv.optionAsMetaKey = true
        applyTheme(to: tv)
        _terminalView = tv
        return tv
    }

    func applyTheme(colorScheme: ColorScheme? = nil) {
        guard let tv = _terminalView else { return }
        applyTheme(to: tv, colorScheme: colorScheme)
    }

    private func applyTheme(to tv: LocalProcessTerminalView, colorScheme: ColorScheme? = nil) {
        let isDark: Bool
        if let colorScheme {
            isDark = (colorScheme == .dark)
        } else {
            isDark = NSApp?.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        }
        if isDark {
            tv.nativeBackgroundColor = NSColor(srgbRed: 0.08, green: 0.09, blue: 0.11, alpha: 0.94)
            tv.nativeForegroundColor = NSColor(srgbRed: 0.92, green: 0.94, blue: 0.97, alpha: 1.0)
            tv.caretColor = NSColor.controlAccentColor
        } else {
            tv.nativeBackgroundColor = NSColor(srgbRed: 0.97, green: 0.98, blue: 0.99, alpha: 0.95)
            tv.nativeForegroundColor = NSColor(srgbRed: 0.11, green: 0.13, blue: 0.16, alpha: 1.0)
            tv.caretColor = NSColor.controlAccentColor
        }
    }

    func startIfNeeded() {
        guard !hasStartedProcess else { return }
        startShellProcess(in: currentDirectory)
    }

    func restart() {
        let tv = terminalView
        if isRunning {
            tv.terminate()
        }
        tv.feed(text: "\r\n\u{1B}[2m─── Restarting shell ───\u{1B}[0m\r\n")
        startShellProcess(in: currentDirectory)
    }

    func clearScreen() {
        guard let tv = _terminalView else { return }
        tv.feed(text: "\u{1B}[2J\u{1B}[3J\u{1B}[H")
        if isRunning {
            tv.send(txt: "\u{0C}")
        }
    }

    func terminate() {
        guard let tv = _terminalView else { return }
        if isRunning {
            tv.terminate()
        }
        isRunning = false
    }

    /// Captures the user's highlighted terminal selection, or falls back to the last `maxLines`
    /// non-empty lines from the active buffer so build errors can be sent to chat in one click.
    func captureSelectionOrTail(maxLines: Int = 40) -> String? {
        guard let tv = _terminalView else { return nil }
        if let selected = tv.getSelection()?.trimmingCharacters(in: .whitespacesAndNewlines), !selected.isEmpty {
            return selected
        }
        let data = tv.getBufferAsData(kind: .active, encoding: .utf8)
        guard let fullText = String(data: data, encoding: .utf8) else { return nil }
        let nonEmpty = fullText
            .components(separatedBy: .newlines)
            .map { $0.replacingOccurrences(of: "\\s+$", with: "", options: .regularExpression) }
            .filter { !$0.isEmpty }
        guard !nonEmpty.isEmpty else { return nil }
        return nonEmpty.suffix(maxLines).joined(separator: "\n")
    }

    private func startShellProcess(in dir: String) {
        let tv = terminalView
        let shell = Self.defaultShellPath()
        let shellName = URL(fileURLWithPath: shell).lastPathComponent
        var env = ProcessInfo.processInfo.environment
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env["TERM_PROGRAM"] = "Anvil"
        if env["LANG"] == nil {
            env["LANG"] = "en_US.UTF-8"
        }
        let envArray = env.map { "\($0.key)=\($0.value)" }
        let safeDir = FileManager.default.fileExists(atPath: dir)
            ? dir
            : FileManager.default.homeDirectoryForCurrentUser.path

        hasStartedProcess = true
        isRunning = true
        exitCode = nil
        tv.startProcess(
            executable: shell,
            args: ["-l"],
            environment: envArray,
            execName: "-\(shellName)",
            currentDirectory: safeDir
        )
    }

    nonisolated static func defaultShellPath() -> String {
        let envShell = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh"
        return FileManager.default.isExecutableFile(atPath: envShell) ? envShell : "/bin/zsh"
    }

    // MARK: - LocalProcessTerminalViewDelegate

    func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}

    func setTerminalTitle(source: LocalProcessTerminalView, title: String) {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            self.title = trimmed
        }
    }

    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {
        guard let directory, !directory.isEmpty else { return }
        if let url = URL(string: directory), url.isFileURL {
            self.currentDirectory = url.path
        } else if FileManager.default.fileExists(atPath: directory) {
            self.currentDirectory = directory
        }
    }

    func processTerminated(source: TerminalView, exitCode: Int32?) {
        self.isRunning = false
        self.exitCode = exitCode
        let codeLabel = exitCode.map(String.init) ?? "signal"
        source.feed(text: "\r\n\u{1B}[2m[Process exited (\(codeLabel)) — click Restart to launch a new shell]\u{1B}[0m\r\n")
    }
}

// MARK: - Multi-Tab Terminal Manager

@MainActor
final class TerminalManager: ObservableObject {
    @Published private(set) var tabs: [TerminalTabSession] = []
    @Published var activeTabId: String? = nil

    var activeTab: TerminalTabSession? {
        guard let id = activeTabId else { return tabs.first }
        return tabs.first(where: { $0.id == id }) ?? tabs.first
    }

    func ensureInitialTab(cwd: String, autoStart: Bool = true) {
        if tabs.isEmpty {
            _ = createTab(cwd: cwd, autoStart: autoStart)
        } else if autoStart {
            activeTab?.startIfNeeded()
        }
    }

    @discardableResult
    func createTab(cwd: String, title: String? = nil, autoStart: Bool = true) -> TerminalTabSession {
        let folderName = URL(fileURLWithPath: cwd).lastPathComponent
        let defaultName = title ?? (folderName.isEmpty ? "zsh" : folderName)
        let tab = TerminalTabSession(cwd: cwd, title: defaultName)
        tabs.append(tab)
        activeTabId = tab.id
        if autoStart {
            tab.startIfNeeded()
        }
        return tab
    }

    func selectTab(id: String) {
        guard tabs.contains(where: { $0.id == id }) else { return }
        activeTabId = id
    }

    func renameTab(id: String, newTitle: String) {
        guard let tab = tabs.first(where: { $0.id == id }) else { return }
        let trimmed = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        tab.customTitle = trimmed.isEmpty ? nil : trimmed
    }

    func closeTab(id: String) {
        guard let idx = tabs.firstIndex(where: { $0.id == id }) else { return }
        let removed = tabs.remove(at: idx)
        removed.terminate()
        if activeTabId == id {
            if tabs.isEmpty {
                activeTabId = nil
            } else {
                let nextIdx = min(idx, tabs.count - 1)
                activeTabId = tabs[nextIdx].id
            }
        }
    }

    func closeAllTabs() {
        for tab in tabs {
            tab.terminate()
        }
        tabs.removeAll()
        activeTabId = nil
    }
}

// MARK: - AppKit SwiftTerm Host Container

private struct TerminalHostRepresentable: NSViewRepresentable {
    @ObservedObject var tab: TerminalTabSession
    let colorScheme: ColorScheme

    func makeNSView(context: Context) -> NSView {
        let container = NSView()
        container.wantsLayer = true
        mount(tab: tab, in: container)
        return container
    }

    func updateNSView(_ container: NSView, context: Context) {
        tab.applyTheme(colorScheme: colorScheme)
        if container.subviews.first !== tab.terminalView {
            mount(tab: tab, in: container)
        }
    }

    private func mount(tab: TerminalTabSession, in container: NSView) {
        for sub in container.subviews {
            sub.removeFromSuperview()
        }
        let tv = tab.terminalView
        tv.translatesAutoresizingMaskIntoConstraints = false
        tab.applyTheme(colorScheme: colorScheme)
        container.addSubview(tv)
        NSLayoutConstraint.activate([
            tv.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            tv.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            tv.topAnchor.constraint(equalTo: container.topAnchor),
            tv.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
        tab.startIfNeeded()
        DispatchQueue.main.async {
            tv.window?.makeFirstResponder(tv)
        }
    }
}

// MARK: - VS Code–Style Multi-Tab Bottom Terminal Panel

struct TerminalPanelView: View {
    @ObservedObject var manager: TerminalManager
    let activeWorkspacePath: String
    let onSendToChat: (String) -> Void
    let onClosePanel: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var hoveredTabId: String? = nil
    @State private var renamingTabId: String? = nil
    @State private var renameDraft: String = ""
    @State private var sentFeedback: Bool = false

    var body: some View {
        VStack(spacing: 0) {
            // VS Code–style tab bar
            HStack(spacing: 6) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        ForEach(manager.tabs) { tab in
                            TerminalTabPillView(
                                tab: tab,
                                isSelected: tab.id == manager.activeTab?.id,
                                isHovered: hoveredTabId == tab.id,
                                isRenaming: renamingTabId == tab.id,
                                renameDraft: $renameDraft,
                                onSelect: {
                                    manager.selectTab(id: tab.id)
                                },
                                onBeginRename: {
                                    renameDraft = tab.displayTitle
                                    renamingTabId = tab.id
                                },
                                onCommitRename: {
                                    manager.renameTab(id: tab.id, newTitle: renameDraft)
                                    renamingTabId = nil
                                },
                                onClose: {
                                    manager.closeTab(id: tab.id)
                                    if manager.tabs.isEmpty {
                                        onClosePanel()
                                    }
                                }
                            )
                            .onHover { hovering in
                                hoveredTabId = hovering ? tab.id : (hoveredTabId == tab.id ? nil : hoveredTabId)
                            }
                        }

                        Button {
                            manager.createTab(cwd: activeWorkspacePath)
                        } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(SwiftUI.Color.secondary)
                                .frame(width: 22, height: 22)
                                .background(SwiftUI.Color.primary.opacity(0.05))
                                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help("New terminal tab in \(URL(fileURLWithPath: activeWorkspacePath).lastPathComponent)")
                    }
                    .padding(.vertical, 4)
                }

                Spacer(minLength: 4)

                // Terminal quick actions
                HStack(spacing: 4) {
                    Button {
                        if let text = manager.activeTab?.captureSelectionOrTail(maxLines: 40), !text.isEmpty {
                            onSendToChat("```terminal\n\(text)\n```")
                            sentFeedback = true
                            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                                sentFeedback = false
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: sentFeedback ? "checkmark" : "arrow.up.message")
                                .font(.system(size: 10.5, weight: .medium))
                            Text(sentFeedback ? "Sent" : "Send to Chat")
                                .font(AnvilFont.captionUIMedium)
                        }
                        .foregroundStyle(sentFeedback ? SwiftUI.Color.green : SwiftUI.Color.secondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 4)
                        .background(SwiftUI.Color.primary.opacity(0.05))
                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(manager.activeTab == nil)
                    .help("Insert selected terminal text (or recent output) into the chat composer")

                    Button {
                        manager.activeTab?.clearScreen()
                    } label: {
                        Image(systemName: "eraser")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(SwiftUI.Color.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(manager.activeTab == nil)
                    .help("Clear terminal")

                    Button {
                        manager.activeTab?.restart()
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(SwiftUI.Color.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(manager.activeTab == nil)
                    .help("Restart shell in current tab")

                    Button {
                        onClosePanel()
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(SwiftUI.Color.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Hide terminal panel (⌃`)")
                }
            }
            .padding(.horizontal, 10)
            .background(SwiftUI.Color.primary.opacity(0.03))

            Divider().opacity(0.4)

            if let activeTab = manager.activeTab {
                TerminalHostRepresentable(tab: activeTab, colorScheme: colorScheme)
                    .id(activeTab.id)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                VStack(spacing: 8) {
                    Spacer()
                    Button {
                        manager.createTab(cwd: activeWorkspacePath)
                    } label: {
                        Label("New Terminal", systemImage: "terminal")
                            .font(AnvilFont.secondaryUIMedium)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    Spacer()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .onAppear {
            manager.ensureInitialTab(cwd: activeWorkspacePath)
        }
    }
}

private struct TerminalTabPillView: View {
    @ObservedObject var tab: TerminalTabSession
    let isSelected: Bool
    let isHovered: Bool
    let isRenaming: Bool
    @Binding var renameDraft: String
    let onSelect: () -> Void
    let onBeginRename: () -> Void
    let onCommitRename: () -> Void
    let onClose: () -> Void

    private var statusDotColor: SwiftUI.Color {
        if tab.isRunning { return SwiftUI.Color.green }
        if tab.exitCode == 0 { return SwiftUI.Color.secondary.opacity(0.6) }
        return SwiftUI.Color.orange
    }

    var body: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(statusDotColor)
                .frame(width: 6, height: 6)

            if isRenaming {
                TextField("Tab name", text: $renameDraft)
                    .textFieldStyle(.plain)
                    .font(AnvilFont.captionUIMedium)
                    .frame(width: 84)
                    .onSubmit {
                        onCommitRename()
                    }
            } else {
                Text(tab.displayTitle)
                    .font(AnvilFont.captionUIMedium)
                    .foregroundStyle(isSelected ? SwiftUI.Color(nsColor: .labelColor) : SwiftUI.Color.secondary)
                    .lineLimit(1)
                    .onTapGesture(count: 2) {
                        onBeginRename()
                    }
                    .onTapGesture(count: 1) {
                        onSelect()
                    }
            }

            if isSelected || isHovered {
                Button {
                    onClose()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(SwiftUI.Color.secondary)
                        .frame(width: 14, height: 14)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Close terminal tab")
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(
                    isSelected
                        ? SwiftUI.Color.accentColor.opacity(0.15)
                        : (isHovered ? SwiftUI.Color.primary.opacity(0.06) : SwiftUI.Color.clear)
                )
        )
        .overlay(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .stroke(isSelected ? SwiftUI.Color.accentColor.opacity(0.30) : SwiftUI.Color.clear, lineWidth: 0.75)
        )
    }
}
