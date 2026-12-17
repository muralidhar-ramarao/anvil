import SwiftUI

// MARK: - Column 1: Projects Sidebar

struct ProjectsSidebarView: View {
    @ObservedObject var client: AnvilClient

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Projects")
                    .font(.headline)
                Spacer()
                Button {
                    client.addProjectFolder()
                } label: {
                    Image(systemName: "folder.badge.plus")
                }
                .buttonStyle(.borderless)
                .help("Add Project Folder (⇧⌘O)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            Divider()

            List {
                ForEach(client.projects) { project in
                    let isSelected = project.path == client.workspacePath
                    Button {
                        client.selectProject(project)
                    } label: {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: isSelected ? "folder.fill" : "folder")
                                .foregroundStyle(isSelected ? Color.accentColor : Color.secondary)
                                .padding(.top, 2)

                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 4) {
                                    Text(project.name)
                                        .font(.callout)
                                        .fontWeight(isSelected ? .semibold : .regular)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if isSelected {
                                        Circle()
                                            .fill(client.isConnected ? Color.green : Color.orange)
                                            .frame(width: 6, height: 6)
                                    }
                                }
                                Text(project.displayPath)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)

                                if isSelected, let branch = client.gitBranch {
                                    Label(branch, systemImage: "arrow.triangle.branch")
                                        .font(.caption2)
                                        .foregroundStyle(.purple)
                                        .lineLimit(1)
                                        .padding(.top, 1)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                        .padding(.horizontal, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 6)
                                .fill(isSelected ? Color.accentColor.opacity(0.14) : Color.clear)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
                    .contextMenu {
                        Button("Reveal in Finder") {
                            client.revealProjectInFinder(project)
                        }
                        if client.projects.count > 1 {
                            Divider()
                            Button("Remove from Projects", role: .destructive) {
                                client.removeProject(project)
                            }
                        }
                    }
                }
            }
            .listStyle(.sidebar)

            Divider()

            Button {
                client.addProjectFolder()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "plus.circle")
                    Text("Add Project…")
                    Spacer()
                }
                .font(.callout)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }
}

// MARK: - Column 2: Per-Project Sessions Column

struct SessionsColumnView: View {
    @ObservedObject var client: AnvilClient
    @State private var searchQuery: String = ""

    private static let relativeDateFormatter: RelativeDateTimeFormatter = {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter
    }()

    private var activeProjectName: String {
        URL(fileURLWithPath: client.workspacePath).lastPathComponent
    }

    private var filteredSessions: [SessionItem] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return client.sessions }
        return client.sessions.filter { $0.title.lowercased().contains(q) }
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(activeProjectName)
                            .font(.headline)
                            .lineLimit(1)
                        Text("\(client.sessions.count) session\(client.sessions.count == 1 ? "" : "s")")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button {
                        client.switchSession(nil)
                    } label: {
                        Label("New", systemImage: "square.and.pencil")
                            .font(.caption)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(!client.isConnected || client.isBusy)
                    .help("Create a new session in \(activeProjectName) (⌘N)")
                }

                if client.sessions.count > 3 {
                    HStack(spacing: 6) {
                        Image(systemName: "magnifyingglass")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        TextField("Filter sessions…", text: $searchQuery)
                            .textFieldStyle(.plain)
                            .font(.caption)
                        if !searchQuery.isEmpty {
                            Button {
                                searchQuery = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Color(nsColor: .textBackgroundColor))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6)
                            .stroke(Color.secondary.opacity(0.22), lineWidth: 1)
                    )
                }
            }
            .padding(10)

            Divider()

            if filteredSessions.isEmpty {
                VStack(spacing: 10) {
                    Spacer()
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.system(size: 28))
                        .foregroundStyle(.secondary.opacity(0.6))
                    Text(client.sessions.isEmpty ? "No sessions yet" : "No matching sessions")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    if client.sessions.isEmpty {
                        Button {
                            client.switchSession(nil)
                        } label: {
                            Label("New Session", systemImage: "plus.bubble")
                        }
                        .buttonStyle(.bordered)
                        .disabled(!client.isConnected)
                    }
                    Spacer()
                }
                .padding()
                .frame(maxWidth: .infinity)
            } else {
                List {
                    ForEach(filteredSessions) { session in
                        let isActive = session.id == client.sessionId
                        Button {
                            if !isActive {
                                client.switchSession(session.id)
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(session.title)
                                    .font(.callout)
                                    .fontWeight(isActive ? .semibold : .regular)
                                    .foregroundStyle(isActive ? Color.primary : Color.primary.opacity(0.85))
                                    .lineLimit(2)

                                HStack(spacing: 6) {
                                    Text("\(session.messageCount) msg\(session.messageCount == 1 ? "" : "s")")
                                        .font(.caption2)
                                        .foregroundStyle(Color.secondary)
                                    Text("•")
                                        .font(.caption2)
                                        .foregroundStyle(Color.secondary.opacity(0.6))
                                    Text(Self.relativeDateFormatter.localizedString(for: session.updatedAt, relativeTo: Date()))
                                        .font(.caption2)
                                        .foregroundStyle(Color.secondary)
                                    Spacer()
                                }

                                if let shortModel = session.shortModelLabel {
                                    HStack(spacing: 4) {
                                        Image(systemName: "pin.fill")
                                            .font(.system(size: 8))
                                        Text(shortModel)
                                            .font(.system(size: 10, design: .monospaced))
                                            .lineLimit(1)
                                    }
                                    .foregroundStyle(isActive ? Color.accentColor : Color.secondary)
                                }
                            }
                            .padding(.vertical, 6)
                            .padding(.horizontal, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 6)
                                    .fill(isActive ? Color.accentColor.opacity(0.15) : Color.clear)
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!client.isConnected || client.isBusy)
                        .listRowInsets(EdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6))
                        .contextMenu {
                            if let sticky = session.model {
                                Button("Resume with \(session.shortModelLabel ?? sticky)") {
                                    client.switchSession(session.id)
                                }
                            }
                            Menu("Resume with Different Model…") {
                                let grouped = Dictionary(grouping: client.discoveredModels, by: { $0.provider })
                                ForEach(grouped.keys.sorted(), id: \.self) { provider in
                                    Menu(provider.capitalized) {
                                        ForEach(grouped[provider] ?? []) { m in
                                            Button(m.name) {
                                                client.switchSession(session.id, overrideModel: m.id)
                                            }
                                        }
                                    }
                                }
                            }
                            Divider()
                            Button("Delete Session", role: .destructive) {
                                client.deleteSession(session.id)
                            }
                        }
                    }
                }
                .listStyle(.inset)
            }
        }
    }
}
