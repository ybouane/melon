import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Settings ▸ Spaces: every Space in the switcher's order, to reorder (drag a row, or its arrows), edit (name, icon,
/// colours, location — the same editor the sidebar opens), switch to, or delete, and to make a new one.
struct SpacesSettingsPane: View {
    @ObservedObject var model: AppModel
    let browser: BrowserModel?
    @State private var dragging: String?
    @State private var hovered: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            DialogSection(title: "Your Spaces",
                          footer: "Drag a Space to reorder it; the order is the Space switcher's, left to right. Double-click a Space to edit it.") {
                if model.spaces.isEmpty {
                    DialogCard { Text("No Spaces yet.").font(.system(size: 12)).foregroundStyle(DialogTheme.secondary).padding(14) }
                } else {
                    DialogCard {
                        ForEach(model.spaces) { space in
                            row(space)
                                .onDrag {
                                    dragging = space.id
                                    return NSItemProvider(object: space.id as NSString)
                                }
                                .onDrop(of: [UTType.text], delegate: SpaceRowDrop(target: space.id, model: model, dragging: $dragging))
                        }
                    }
                }
            }
            HStack {
                Button { newSpace() } label: { Label("New Space…", systemImage: "plus") }
                    .buttonStyle(SoftButton(prominent: false))
                Spacer()
            }
        }
        // A drag let go outside the rows still keeps (and saves) the order it showed.
        .onDrop(of: [UTType.text], delegate: SpaceRowDrop(target: nil, model: model, dragging: $dragging))
    }

    private func row(_ space: Space) -> some View {
        let index = model.spaces.firstIndex(where: { $0.id == space.id }) ?? 0
        let active = model.activeSpaceId == space.id
        let isHovered = hovered == space.id
        return HStack(spacing: 12) {
            Image(systemName: "line.3.horizontal").font(.system(size: 11, weight: .semibold))
                .foregroundStyle(DialogTheme.label).frame(width: 14)
                .help("Drag to reorder")
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Theme.accent(space.accent).opacity(0.22))
                RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Theme.accent(space.accent).opacity(0.55))
                SpaceIconView(icon: space.icon, size: 15).foregroundStyle(Theme.accent(space.accent))
            }
            .frame(width: 32, height: 32)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(space.name).font(.system(size: 13, weight: .semibold)).foregroundStyle(DialogTheme.text).lineLimit(1)
                    if active {
                        Text("Current").font(.system(size: 9.5, weight: .bold)).tracking(0.4)
                            .foregroundStyle(Theme.accent(space.accent))
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Capsule().fill(Theme.accent(space.accent).opacity(0.16)))
                    }
                }
                Text(detail(space)).font(.system(size: 11)).foregroundStyle(DialogTheme.secondary).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 8)
            HStack(spacing: 2) {
                iconButton("chevron.up", help: "Move up", disabled: index == 0) { move(space.id, by: -1) }
                iconButton("chevron.down", help: "Move down", disabled: index == model.spaces.count - 1) { move(space.id, by: 1) }
                if !active { iconButton("arrow.right.circle", help: "Switch to this Space") { switchTo(space.id) } }
                iconButton("pencil", help: "Edit name, icon, colours and location") { edit(space) }
                iconButton("trash", help: "Delete this Space", destructive: true, disabled: model.spaces.count <= 1) { delete(space) }
            }
            .opacity(isHovered ? 1 : 0.45)
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .background(isHovered ? DialogTheme.cardHi.opacity(0.6) : Color.clear)
        .opacity(dragging == space.id ? 0.45 : 1)
        .contentShape(Rectangle())
        .onHover { h in hovered = h ? space.id : (hovered == space.id ? nil : hovered) }
        .onTapGesture(count: 2) { edit(space) }
    }

    private func iconButton(_ symbol: String, help: String, destructive: Bool = false, disabled: Bool = false,
                            action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(destructive ? Color(hex: 0xFF8A80) : DialogTheme.text)
                .frame(width: 26, height: 26)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.3 : 1)
        .help(help)
    }

    /// Where it lives and what's open in it: "~/Projects/melon · 4 tabs".
    private func detail(_ space: Space) -> String {
        var parts: [String] = []
        let path = space.folder?.path.map { ($0 as NSString).abbreviatingWithTildeInPath }
        if let ssh = space.folder?.ssh {
            parts.append(path.map { "\(ssh): \($0)" } ?? ssh)
        } else if space.folder?.environmentId != nil {
            parts.append(path.map { "Melon Server: \($0)" } ?? "On a Melon Server")
        } else if let path, !path.isEmpty {
            parts.append(path)
        } else {
            parts.append("No folder")
        }
        if let browser {
            let n = browser.tabs.filter { $0.spaceId == space.id }.count
            parts.append(n == 1 ? "1 tab" : "\(n) tabs")
        }
        return parts.joined(separator: " · ")
    }

    private func move(_ id: String, by delta: Int) {
        var ids = model.spaces.map(\.id)
        guard let i = ids.firstIndex(of: id) else { return }
        let j = i + delta
        guard ids.indices.contains(j) else { return }
        ids.swapAt(i, j)
        withAnimation(.easeOut(duration: 0.15)) { model.reorderSpaces(ids) }
    }

    private func switchTo(_ id: String) {
        model.activeSpaceId = id
        browser?.currentSpaceId = id
    }

    private func edit(_ space: Space) {
        guard let w = SettingsDialog.window else { return }
        SpaceEditor.present(space: space, model: model, over: w)
    }

    private func delete(_ space: Space) {
        let n = browser?.tabs.filter { $0.spaceId == space.id }.count ?? 0
        SpaceDeleteDialog.present(space: space, tabCount: n, model: model, over: SettingsDialog.window)
    }

    private func newSpace() {
        guard let w = SettingsDialog.window else { return }
        SpaceEditor.present(space: nil, model: model, over: w)
    }
}

/// Live reorder while a row is dragged over another; the order is saved on drop.
private struct SpaceRowDrop: DropDelegate {
    let target: String?
    let model: AppModel
    @Binding var dragging: String?

    func dropEntered(info: DropInfo) {
        guard let target, let from = dragging, from != target else { return }
        var ids = model.spaces.map(\.id)
        guard let i = ids.firstIndex(of: from), let j = ids.firstIndex(of: target) else { return }
        ids.remove(at: i)
        ids.insert(from, at: j)
        withAnimation(.easeOut(duration: 0.15)) { model.reorderSpacesLocal(ids) }
    }

    func dropUpdated(info: DropInfo) -> DropProposal? { DropProposal(operation: .move) }

    func performDrop(info: DropInfo) -> Bool {
        if dragging != nil { model.reorderSpaces(model.spaces.map(\.id)) }
        dragging = nil
        return true
    }
}
