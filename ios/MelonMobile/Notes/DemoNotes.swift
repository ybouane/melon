import Foundation
import MelonKit

/// The `MELON_DEMO=1` launch's notes: a store of its own (fresh each launch, never the real one) with a few notes in the
/// demo "melon" Space. Their text goes to the editor as `seed` Markdown (the phone has no Yjs to make documents).
@MainActor
enum DemoNotes {
    private static var seeds: [String: String] = [:]

    static func store() -> NotesStore {
        let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("demo-notes", isDirectory: true)
        try? FileManager.default.removeItem(at: folder)
        let s = NotesStore(folder: folder)
        let specs = s.createFolder(spaceId: "melon", parentId: nil, title: "Specs", icon: "📐")
        let plan = s.createNote(spaceId: "melon", parentId: specs.id, title: "Notes v2 on the phone", icon: "📝")
        seeds[plan.id] = """
        # Notes v2 on the phone

        Notes sync **end-to-end encrypted** between the Macs and this phone.

        - [x] Tree with folders
        - [x] Yjs ops stored as bytes
        - [ ] Compaction from the open editor

        > The editor page merges every update; the phone only keeps the bytes.
        """
        let sync = s.createNote(spaceId: "melon", parentId: specs.id, title: "Sync protocol", icon: "🔒")
        seeds[sync.id] = "# Sync protocol\n\n`notes` and `noteops`, pulled with `include=notes,noteops`."
        let ideas = s.createNote(spaceId: "melon", parentId: nil, title: "Ideas", icon: "💡")
        seeds[ideas.id] = "# Ideas\n\n1. Tab-to-search for notes\n2. Share a note as Markdown"
        let meeting = s.createNote(spaceId: "melon", parentId: nil, title: "Weekly sync", icon: nil)
        seeds[meeting.id] = "# Weekly sync\n\nShip the phone build after the Core lands."
        _ = s.createFolder(spaceId: "melon", parentId: nil, title: "Archive", icon: nil)
        for (id, md) in seeds { s.setMarkdown(noteId: id, markdown: md) }
        return s
    }

    /// The demo note's Markdown (nil outside the demo).
    static func seed(for noteId: String, isDemo: Bool) -> String? { isDemo ? seeds[noteId] : nil }
}
