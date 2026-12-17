import Foundation

/// Encapsulates launching, framing, and tearing down the `anvil rpc` child process over NDJSON stdio.
enum AnvilExecutableLocator {
    struct LaunchSpec: Equatable {
        let executable: String
        let arguments: [String]
    }

    static func buildEnrichedPATH(launchExecutable: String, baseEnvironment: [String: String]) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var extraDirs: [String] = []
        let execDir = URL(fileURLWithPath: launchExecutable).deletingLastPathComponent().path
        if !execDir.isEmpty && execDir != "/usr/bin" {
            extraDirs.append(execDir)
        }
        extraDirs.append(contentsOf: [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.cargo/bin",
            "\(home)/.volta/bin",
            "\(home)/.fnm/current/bin",
            "\(home)/.local/share/mise/shims",
            "\(home)/.asdf/shims",
            "\(home)/.npm-global/bin",
            "\(home)/.local/bin",
        ])
        return "\(extraDirs.joined(separator: ":")):\(baseEnvironment["PATH"] ?? "/usr/bin:/bin")"
    }

    static func resolve() -> LaunchSpec? {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path

        var searchBins: [String] = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "\(home)/.volta/bin",
            "\(home)/.fnm/current/bin",
            "\(home)/.local/share/mise/shims",
            "\(home)/.asdf/shims",
            "\(home)/.npm-global/bin",
            "\(home)/.local/bin",
        ]
        let nvmRoot = "\(home)/.nvm/versions/node"
        if let versions = try? fm.contentsOfDirectory(atPath: nvmRoot) {
            for ver in versions.sorted().reversed() {
                searchBins.append("\(nvmRoot)/\(ver)/bin")
            }
        }

        // 0. When running in Debug mode (Xcode ⌘R / `swift run`), prefer this repo's local dist/cli.js
        // so live TS core edits take effect immediately without overwriting an installed runtime.
        #if DEBUG
        let debugRepoCli = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // Core
            .deletingLastPathComponent() // AnvilMac
            .deletingLastPathComponent() // Sources
            .deletingLastPathComponent() // AnvilMac
            .deletingLastPathComponent() // apps
            .deletingLastPathComponent() // repo root
            .appendingPathComponent("dist/cli.js").path
        if fm.fileExists(atPath: debugRepoCli),
           let debugNode = searchBins.map({ "\($0)/node" }).first(where: { fm.isExecutableFile(atPath: $0) }) {
            return LaunchSpec(executable: debugNode, arguments: [debugRepoCli])
        }
        #endif

        // 1. Embedded Info.plist paths captured by build-app.sh (most reliable for /Applications/Anvil.app)
        let plistNode = Bundle.main.object(forInfoDictionaryKey: "AnvilNodePath") as? String
        let plistCli = Bundle.main.object(forInfoDictionaryKey: "AnvilCliScript") as? String
        if let cli = plistCli, !cli.isEmpty, fm.fileExists(atPath: cli) {
            if let node = plistNode, !node.isEmpty, fm.isExecutableFile(atPath: node) {
                return LaunchSpec(executable: node, arguments: [cli])
            }
            if let foundNode = searchBins.map({ "\($0)/node" }).first(where: { fm.isExecutableFile(atPath: $0) }) {
                return LaunchSpec(executable: foundNode, arguments: [cli])
            }
        }

        // 2. Global `anvil` binary across Homebrew, nvm, volta, mise, asdf, npm-global
        for dir in searchBins {
            let candidate = "\(dir)/anvil"
            if fm.isExecutableFile(atPath: candidate) {
                return LaunchSpec(executable: candidate, arguments: [])
            }
        }

        // 3. Standalone runtime or common local paths
        let nodePath = searchBins.map({ "\($0)/node" }).first(where: { fm.isExecutableFile(atPath: $0) })
        let cliCandidates = [
            "\(home)/.local/share/anvil/runtime/dist/cli.js",
            URL(fileURLWithPath: Bundle.main.bundlePath)
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .deletingLastPathComponent()
                .appendingPathComponent("dist/cli.js").path,
            "\(home)/anvil/dist/cli.js",
            "\(home)/Downloads/anvil/dist/cli.js",
            "\(home)/Desktop/anvil/dist/cli.js",
        ]
        if let nodePath {
            for cli in cliCandidates where fm.fileExists(atPath: cli) {
                return LaunchSpec(executable: nodePath, arguments: [cli])
            }
        }
        return nil
    }
}
