import AppKit
import SwiftUI

/// "Delete Space?": what goes with it, named before anything happens. Its tabs close and, when it has notes, every
/// note is listed (they live in the Space, so they're deleted with it, on every device that syncs them). Files in the
/// Space's folder are never touched.
@MainActor
enum SpaceDeleteDialog {
    /// One note or folder of the Space, as `notes.tree` returns it.
    struct NoteNode: Decodable, Identifiable {
        let id: String
        let parentId: String?
        let kind: String
        let title: String
        let icon: String?
        let order: Double
    }
    private struct Tree: Decodable { let nodes: [NoteNode] }

    /// A note as the dialog lists it: its title, emoji and the folders it sits in.
    struct NoteLine: Identifiable, Equatable {
        let id: String
        let title: String
        let icon: String?
        let path: String
    }

    static func present(space: Space, tabCount: Int, model: AppModel, over window: NSWindow?) {
        Task {
            let nodes = await model.client.tryCall("notes.tree", params: ["spaceId": space.id], as: Tree.self)?.nodes ?? []
            let notes = lines(nodes)
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = t("Delete “{name}”?", ["name": space.name])
            alert.informativeText = notes.isEmpty
                ? t("This can't be undone.")
                : t("Its notes are deleted with it. This can't be undone.")
            alert.icon = NSImage(systemSymbolName: "trash", accessibilityDescription: nil)
            let synced = space.isSynced && CloudSessionStore.load() != nil
            let host = NSHostingView(rootView: Summary(space: space, tabCount: tabCount, notes: notes, synced: synced))
            host.frame.size = host.fittingSize
            alert.accessoryView = host
            let delete = alert.addButton(withTitle: notes.isEmpty ? t("Delete Space") : t("Delete Space and Notes"))
            delete.hasDestructiveAction = true
            alert.addButton(withTitle: t("Cancel")).keyEquivalent = "\u{1b}"
            // Return doesn't delete: the person picks the button.
            delete.keyEquivalent = ""
            let finish: (NSApplication.ModalResponse) -> Void = { r in
                guard r == .alertFirstButtonReturn else { return }
                Task {
                    if !notes.isEmpty || !nodes.isEmpty {
                        _ = await model.client.tryCall("notes.removeSpace", params: ["spaceId": space.id], as: RemovedNotes.self)
                    }
                    model.deleteSpace(space.id)
                }
            }
            if let w = window ?? NSApp.keyWindow ?? NSApp.mainWindow, w.isVisible, w.attachedSheet == nil {
                alert.beginSheetModal(for: w, completionHandler: finish)
            } else {
                finish(alert.runModal())
            }
        }
    }
    private struct RemovedNotes: Decodable { let removed: Int }

    /// Every note of the tree, in tree order, with the folders above it.
    static func lines(_ nodes: [NoteNode]) -> [NoteLine] {
        let byId = Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var kids: [String?: [NoteNode]] = [:]
        for n in nodes {
            // A node whose parent is missing or isn't a folder shows at the root (docs/NOTES.md §1).
            let p = n.parentId.flatMap { byId[$0]?.kind == "folder" ? $0 : nil }
            kids[p, default: []].append(n)
        }
        var out: [NoteLine] = []
        var seen = Set<String>()
        func walk(_ parent: String?, _ path: [String]) {
            for n in (kids[parent] ?? []).sorted(by: { ($0.order, $0.id) < ($1.order, $1.id) }) where seen.insert(n.id).inserted {
                let title = n.title.isEmpty ? t("Untitled") : n.title
                if n.kind == "folder" { walk(n.id, path + [title]) }
                else { out.append(NoteLine(id: n.id, title: title, icon: n.icon, path: path.joined(separator: " › "))) }
            }
        }
        walk(nil, [])
        return out
    }

    private struct Summary: View {
        let space: Space
        let tabCount: Int
        let notes: [NoteLine]
        let synced: Bool

        var body: some View {
            VStack(alignment: .leading, spacing: 10) {
                VStack(alignment: .leading, spacing: 6) {
                    fact("square.on.square", tabCount == 0 ? t("No open tabs") : tn(tabCount, "{count} tab closes", "{count} tabs close"))
                    if !notes.isEmpty {
                        fact("note.text", tn(notes.count, "{count} note deleted", "{count} notes deleted"), strong: true)
                    }
                    if let path = space.folder?.path, space.folder?.ssh == nil, space.folder?.environmentId == nil {
                        fact("folder", t("Files in {lastPathComponent} stay on this Mac", ["lastPathComponent": (path as NSString).lastPathComponent]))
                    }
                    if synced { fact("arrow.triangle.2.circlepath", t("Removed from your other devices too")) }
                }
                if !notes.isEmpty { list }
            }
            .frame(width: 300, alignment: .leading)
            .padding(.top, 2)
        }

        private func fact(_ symbol: String, _ text: String, strong: Bool = false) -> some View {
            HStack(spacing: 8) {
                Image(systemName: symbol).font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(strong ? Color.red : Color.secondary).frame(width: 16)
                Text(text).font(.system(size: 12, weight: strong ? .semibold : .regular))
                    .foregroundStyle(strong ? Color.primary : Color.secondary)
            }
        }

        private var list: some View {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(notes) { n in
                        HStack(spacing: 8) {
                            Group {
                                if let icon = n.icon, !icon.isEmpty { Text(icon).font(.system(size: 13)) }
                                else { Image(systemName: "doc.text").font(.system(size: 11.5)).foregroundStyle(.secondary) }
                            }
                            .frame(width: 18)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(n.title).font(.system(size: 12)).lineLimit(1).truncationMode(.tail)
                                if !n.path.isEmpty {
                                    Text(n.path).font(.system(size: 10.5)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 10).padding(.vertical, 5)
                        if n.id != notes.last?.id { Divider().padding(.leading, 36) }
                    }
                }
            }
            .frame(height: min(CGFloat(notes.count) * 34 + 4, 176))
            .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
            .accessibilityLabel(t("Notes that will be deleted"))
        }
    }
}
