import AppKit
import SwiftUI

/// Settings ▸ Spaces: every Space in the switcher's order, to reorder (drag a row, or its arrows), edit (name, icon,
/// colours, location — the same editor the sidebar opens), switch to, or delete, and to make a new one.
struct SpacesSettingsPane: View {
    @ObservedObject var model: AppModel
    let browser: BrowserModel?
    @State private var hovered: String?
    /// The row being dragged, where it started, and how far it has moved from its current slot (for the live offset).
    @State private var dragId: String?
    @State private var dragStart = 0
    @State private var dragOffset: CGFloat = 0

    /// A row's height plus the card's hairline between rows: one step of a drag.
    private let rowHeight: CGFloat = 52
    private var step: CGFloat { rowHeight + 1 }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            DialogSection(title: t("Your Spaces"),
                          footer: t("Click a Space to edit its name, icon, colours and location. Drag one up or down to reorder; the order is the Space switcher's, left to right.")) {
                if model.spaces.isEmpty {
                    DialogCard { Text(t("No Spaces yet.")).font(.system(size: 12)).foregroundStyle(DialogTheme.secondary).padding(14) }
                } else {
                    DialogCard {
                        ForEach(model.spaces) { space in
                            row(space)
                                .offset(y: dragId == space.id ? dragOffset : 0)
                                .zIndex(dragId == space.id ? 1 : 0)
                                .gesture(reorderGesture(space.id))
                        }
                    }
                    // The hover and the lifted row stay inside the card's round corners.
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
            HStack {
                Button { newSpace() } label: { Label(t("New Space…"), systemImage: "plus") }
                    .buttonStyle(SoftButton(prominent: false))
                Spacer()
            }
        }
    }

    /// Drag a row up or down: the list reorders live as it passes other rows, and the order is saved on release. (A drag
    /// gesture, not drag-and-drop: the Settings panel doesn't take drops.)
    private func reorderGesture(_ id: String) -> some Gesture {
        DragGesture(minimumDistance: 4, coordinateSpace: .global)
            .onChanged { v in
                var ids = model.spaces.map(\.id)
                guard let current = ids.firstIndex(of: id) else { return }
                if dragId != id {
                    dragId = id
                    dragStart = current
                }
                let target = min(max(dragStart + Int((v.translation.height / step).rounded()), 0), ids.count - 1)
                if target != current {
                    ids.remove(at: current)
                    ids.insert(id, at: target)
                    withAnimation(.easeOut(duration: 0.12)) { model.reorderSpacesLocal(ids) }
                }
                dragOffset = v.translation.height - CGFloat(target - dragStart) * step
            }
            .onEnded { _ in
                if let moved = dragId, model.spaces.firstIndex(where: { $0.id == moved }) != dragStart {
                    model.reorderSpaces(model.spaces.map(\.id))
                }
                withAnimation(.easeOut(duration: 0.15)) { dragOffset = 0 }
                dragId = nil
            }
    }

    private func row(_ space: Space) -> some View {
        let index = model.spaces.firstIndex(where: { $0.id == space.id }) ?? 0
        let active = model.activeSpaceId == space.id
        let isHovered = hovered == space.id
        return HStack(spacing: 12) {
            Image(systemName: "line.3.horizontal").font(.system(size: 11, weight: .semibold))
                .foregroundStyle(DialogTheme.label).frame(width: 14)
                .help(t("Drag up or down to reorder"))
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
                        Text(t("Current")).font(.system(size: 9.5, weight: .bold)).tracking(0.4)
                            .foregroundStyle(Theme.accent(space.accent))
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Capsule().fill(Theme.accent(space.accent).opacity(0.16)))
                    }
                }
                Text(detail(space)).font(.system(size: 11)).foregroundStyle(DialogTheme.secondary).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 8)
            HStack(spacing: 2) {
                iconButton("chevron.up", help: t("Move up"), disabled: index == 0) { move(space.id, by: -1) }
                iconButton("chevron.down", help: t("Move down"), disabled: index == model.spaces.count - 1) { move(space.id, by: 1) }
                if !active { iconButton("arrow.forward.circle", help: t("Switch to this Space")) { switchTo(space.id) } }
                iconButton("pencil", help: t("Edit name, icon, colours and location")) { edit(space) }
                iconButton("trash", help: t("Delete this Space"), destructive: true, disabled: model.spaces.count <= 1) { delete(space) }
            }
            .opacity(isHovered ? 1 : 0.45)
        }
        .padding(.horizontal, 12)
        .frame(height: rowHeight)
        .background(dragId == space.id ? DialogTheme.cardHi : isHovered ? DialogTheme.cardHi.opacity(0.6) : Color.clear)
        .shadow(color: .black.opacity(dragId == space.id ? 0.35 : 0), radius: 8, y: 2)
        .contentShape(Rectangle())
        .onHover { h in hovered = h ? space.id : (hovered == space.id ? nil : hovered) }
        .onTapGesture { edit(space) }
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
            parts.append(path.map { t("Melon Server: {value}", ["value": $0]) } ?? t("On a Melon Server"))
        } else if let path, !path.isEmpty {
            parts.append(path)
        } else {
            parts.append(t("No folder"))
        }
        if let browser {
            let n = browser.tabs.filter { $0.spaceId == space.id }.count
            parts.append(tn(n, "{count} tab", "{count} tabs"))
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
