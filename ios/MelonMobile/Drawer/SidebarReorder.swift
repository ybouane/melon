import SwiftUI
import UniformTypeIdentifiers
import MelonKit

// The drag's state and its rules are in DrawerLogic.swift, shared with the Android app.

extension View {
    /// The row can be picked up, and other rows of its group dropped before or after it. `draggable` false: a drop
    /// place only (a folder). `horizontal`: the group is laid out sideways (the Favorites grid). Without a `state`
    /// (the strip outside a sidebar) nothing moves.
    @ViewBuilder
    func sidebarReorder(_ state: SidebarDragState?, id: String, group: SidebarMove.Group, spaceId: String,
                        draggable: Bool = true, horizontal: Bool = false) -> some View {
        if let state {
            modifier(SidebarReorderModifier(state: state, row: .init(spaceId: spaceId, group: group, id: id),
                                            draggable: draggable, horizontal: horizontal))
        } else {
            self
        }
    }
}

/// Only Melon's own rows are accepted, never text or links dragged in from elsewhere.
private let sidebarRowType = UTType(importedAs: "surf.melon.sidebar-row")

private struct SidebarReorderModifier: ViewModifier {
    let state: SidebarDragState
    let row: SidebarDragState.Row
    let draggable: Bool
    let horizontal: Bool
    @Environment(AppModel.self) private var model
    @Environment(\.sidebarFolders) private var folders
    @State private var size = CGSize.zero

    /// A kept copy of a Space takes no edits.
    private var editable: Bool { model.directory.space(id: row.spaceId)?.isDetached == false }

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
            .environment(\.sidebarDragItem, dragItem)
            // Only a folder's row isn't draggable: what it holds is inside it.
            .environment(\.sidebarFolders, draggable ? folders : [row] + folders)
            .onDrop(of: [sidebarRowType], delegate: RowDrop(state: state, row: row, folders: folders, size: size, horizontal: horizontal,
                                                          model: model))
            .overlay(alignment: edge) {
                if state.mark?.row == row {
                    Capsule()
                        .fill(model.theme(for: row.spaceId).accent)
                        .frame(width: horizontal ? 3 : nil, height: horizontal ? nil : 3)
                        .offset(x: horizontal ? nudge * 5 : 0, y: horizontal ? 0 : nudge * 1.5)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            // The landing place opens up (the row it lands beside moves away) instead of only drawing a line.
            .padding(horizontal ? (after ? .trailing : .leading) : (after ? .bottom : .top), state.mark?.row == row ? 18 : 0)
            .animation(.snappy(duration: 0.2), value: state.mark)
            .accessibilityActions {
                if draggable && editable {
                    Button(L("Move Up")) { step(-1) }
                    Button(L("Move Down")) { step(1) }
                }
            }
    }

    private func pickUp() -> NSItemProvider {
        state.dragged = row
        Haptics.tap()
        let item = NSItemProvider()
        let data = Data(row.id.utf8)
        item.registerDataRepresentation(forTypeIdentifier: sidebarRowType.identifier, visibility: .ownProcess) { done in
            done(data, nil)
            return nil
        }
        return item
    }

    private var dragItem: (@MainActor () -> NSItemProvider)? {
        guard draggable && editable else { return nil }
        return { pickUp() }
    }

    private var after: Bool { state.mark?.after == true }
    private var nudge: CGFloat { after ? 1 : -1 }
    private var edge: Alignment { horizontal ? (after ? .trailing : .leading) : (after ? .bottom : .top) }

    private func step(_ offset: Int) { model.stepRow(row, by: offset) }
}

extension EnvironmentValues {
    /// Picks up the row this view draws (set by `sidebarReorder`).
    @Entry fileprivate var sidebarDragItem: (@MainActor () -> NSItemProvider)? = nil
    /// The folder rows this view sits inside, innermost first.
    @Entry fileprivate var sidebarFolders: [SidebarDragState.Row] = []
}

extension View {
    /// Where the drag starts: the row's own button, before its `contextMenu`. The system only turns a long press that
    /// opened a menu into a drag when both sit on the same view.
    func sidebarDragSource() -> some View { modifier(SidebarDragSource()) }
}

private struct SidebarDragSource: ViewModifier {
    @Environment(\.sidebarDragItem) private var item
    @Environment(\.colorScheme) private var scheme
    @State private var size = CGSize.zero

    func body(content: Content) -> some View {
        if let item {
            content
                .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
                .onDrag { item() } preview: { lifted(content) }
        } else {
            content
        }
    }

    /// What follows the finger: the row itself on a raised glass card with a soft shadow, not the system's small
    /// placeholder copy. The row keeps its own width and height.
    private func lifted(_ content: Content) -> some View {
        content
            .frame(width: size.width > 0 ? size.width : nil, height: size.height > 0 ? size.height : nil)
            .padding(6)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(Color.primary.opacity(scheme == .dark ? 0.14 : 0.08), lineWidth: 0.5))
            .shadow(color: .black.opacity(0.28), radius: 14, y: 8)
            .padding(14)   // room for the shadow inside the preview's bounds
            .contentShape(.dragPreview, RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

private struct RowDrop: DropDelegate {
    let state: SidebarDragState
    let row: SidebarDragState.Row
    let folders: [SidebarDragState.Row]
    let size: CGSize
    let horizontal: Bool
    let model: AppModel

    /// Where the dragged row would land from here.
    private func landing(_ info: DropInfo) -> SidebarDragState.Mark? {
        guard info.hasItemsConforming(to: [sidebarRowType]), let d = state.dragged else { return nil }
        let after = horizontal ? info.location.x > size.width / 2 : info.location.y > size.height / 2
        return model.sidebarLanding(d, over: row, folders: folders, after: after)
    }

    func validateDrop(info: DropInfo) -> Bool { landing(info) != nil }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        guard let mark = landing(info) else { return nil }
        if state.mark != mark { state.mark = mark; Haptics.select() }
        return DropProposal(operation: .move)
    }

    func dropExited(info: DropInfo) {
        if let marked = state.mark?.row, marked == row || folders.contains(marked) { state.mark = nil }
    }

    func performDrop(info: DropInfo) -> Bool {
        defer { state.mark = nil; state.dragged = nil }
        guard let mark = landing(info), let d = state.dragged else { return false }
        model.sidebarDrop(d, at: mark)
        return true
    }
}
