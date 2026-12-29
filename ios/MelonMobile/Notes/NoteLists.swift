import Foundation
import MelonKit

// What the notes screens show of the store, without their views (Android shows the same).

extension NotesStore {
    /// "Specs › Drafts" for a search result.
    func folderPath(of n: NoteNode) -> String? {
        var names: [String] = []
        var seen: Set<String> = [n.id]
        var cur = n.parentId.flatMap { node(id: $0) }
        while let c = cur, c.isFolder, seen.insert(c.id).inserted {
            names.insert(c.shownTitle, at: 0)
            cur = c.parentId.flatMap { node(id: $0) }
        }
        return names.isEmpty ? nil : names.joined(separator: " › ")
    }

    /// The note as one Markdown document: its title as the heading, then the editor's text.
    func markdownExport(_ node: NoteNode, title: String) -> String {
        let body = markdown(noteId: node.id) ?? ""
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? body : "# \(t)\n\n\(body)"
    }

    /// The folders a node can move to (outside its own subtree), as the tree shows them.
    func moveRows(for node: NoteNode, spaceId: String) -> [(node: NoteNode, depth: Int)] {
        let allowed = Set(moveTargets(for: node.id).map(\.id))
        func flatten(_ items: [NoteTreeItem], depth: Int) -> [(node: NoteNode, depth: Int)] {
            items.flatMap { i -> [(node: NoteNode, depth: Int)] in
                guard let children = i.children else { return [] }
                return [(i.node, depth)] + flatten(children, depth: depth + 1)
            }
        }
        return flatten(tree(spaceId: spaceId), depth: 0).filter { allowed.contains($0.node.id) }
    }
}

extension NoteNode {
    var deleteWarning: String { isFolder ? L("Its notes and folders are deleted too, on every device.") : L("It's deleted on every device.") }
}

extension NotesSyncStatus {
    /// Only when it matters: notes waiting for the key, offline, or failing.
    var footnote: String? {
        switch self {
        case .locked: L("Saved on this phone. Notes sync once this phone has your account key.")
        case .offline: L("Offline. Changes sync when you're back online.")
        case .failed(let why): L("Couldn't sync notes: {why}", ["why": why])
        case .off, .syncing, .upToDate: nil
        }
    }

    var footnoteSymbol: String {
        switch self {
        case .locked: "lock"
        case .offline: "wifi.slash"
        default: "exclamationmark.triangle"
        }
    }
}
