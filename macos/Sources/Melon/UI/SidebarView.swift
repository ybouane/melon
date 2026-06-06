import SwiftUI

/// The sidebar — NATIVE SwiftUI (PLAN.md §4, §5). The Arc-style switchers + Space switcher.
/// Implemented in SwiftUI (not a web app) for a native feel; it reads Spaces from the Core.
struct SidebarView: View {
    @ObservedObject var model: AppModel
    @State private var switcher = "Tabs"
    private let switchers = ["Tabs", "Files", "Git", "Agents", "Search"]

    var body: some View {
        VStack(spacing: 0) {
            // Switcher row (fixed, muscle-memory — §5).
            HStack(spacing: 4) {
                ForEach(switchers, id: \.self) { s in
                    Button(s) { switcher = s }
                        .buttonStyle(.plain)
                        .font(.system(size: 10))
                        .padding(.vertical, 4).padding(.horizontal, 6)
                        .background(switcher == s ? Color.secondary.opacity(0.2) : .clear)
                        .cornerRadius(4)
                }
            }
            .padding(8)
            Divider()

            // The active list (Tabs by default). The web content area shows the panes; here we
            // surface Space-level navigation natively.
            List {
                Section("OPEN PROJECT") {
                    if let active = model.spaces.first(where: { $0.id == model.activeSpaceId }) {
                        Label(active.name, systemImage: active.folder != nil ? "folder" : "globe")
                        if let path = active.folder?.path {
                            Text(path).font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                        }
                    } else {
                        Text("No Space selected").foregroundStyle(.secondary).font(.system(size: 11))
                    }
                }
            }
            .listStyle(.sidebar)

            Divider()
            // Space switcher (bottom, Arc-style — the project switcher).
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(model.spaces) { space in
                        SpaceIcon(space: space,
                                  active: space.id == model.activeSpaceId,
                                  status: model.spaceStatus[space.id] ?? .idle) {
                            model.activeSpaceId = space.id
                        }
                    }
                    Button { promptNewSpace() } label: {
                        Image(systemName: "plus").frame(width: 30, height: 30)
                    }
                    .buttonStyle(.plain)
                    .background(Color.secondary.opacity(0.12)).cornerRadius(8)
                }
                .padding(8)
            }
        }
        .frame(minWidth: 200)
        .background(Color(nsColor: .underPageBackgroundColor))
    }

    private func promptNewSpace() {
        let alert = NSAlert()
        alert.messageText = "New Space (project)"
        alert.informativeText = "Name and optional folder path. A folder-backed Space scopes git/terminal/agents to it."
        let name = NSTextField(frame: NSRect(x: 0, y: 28, width: 280, height: 22))
        name.placeholderString = "Name"
        let folder = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 22))
        folder.placeholderString = "Folder path (optional)"
        let stack = NSView(frame: NSRect(x: 0, y: 0, width: 280, height: 52))
        stack.addSubview(name); stack.addSubview(folder)
        alert.accessoryView = stack
        alert.addButton(withTitle: "Create")
        alert.addButton(withTitle: "Cancel")
        if alert.runModal() == .alertFirstButtonReturn, !name.stringValue.isEmpty {
            model.createSpace(name: name.stringValue, folder: folder.stringValue)
        }
    }
}

private struct SpaceIcon: View {
    let space: Space
    let active: Bool
    let status: AmbientStatus
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack(alignment: .topTrailing) {
                Text(space.icon ?? String(space.name.prefix(1)).uppercased())
                    .frame(width: 30, height: 30)
                    .background(Color.secondary.opacity(0.12))
                    .cornerRadius(8)
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(active ? Color.accentColor : .clear, lineWidth: 2))
                if status != .idle {
                    Circle().fill(statusColor).frame(width: 8, height: 8).offset(x: 3, y: -3)
                }
            }
        }
        .buttonStyle(.plain)
        .help(space.name)
    }

    private var statusColor: Color {
        switch status {
        case .running: return .yellow
        case .needsYou: return .orange
        case .doneUnseen: return .green
        case .idle: return .clear
        }
    }
}
