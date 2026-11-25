import SwiftUI
import MelonKit

/// Change Icon: type any emoji, or pick one of a small grid; Remove Icon goes back to the default glyph.
struct NoteIconPicker: View {
    let current: String?
    let isFolder: Bool
    let pick: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var typed = ""
    @FocusState private var fieldFocused: Bool

    static let choices = ["📝", "📄", "📁", "📌", "💡", "✅", "📅", "📚", "🧠", "🚀", "🐛", "🔧", "🎯", "📈", "💬", "🔒",
                          "⭐️", "❤️", "🔥", "🌱", "🍉", "🎨", "🧪", "📦", "🗺️", "🏠", "✈️", "🎵", "📷", "🧾", "⚙️", "🤖"]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    TextField("Type an emoji", text: $typed)
                        .font(.title2)
                        .textFieldStyle(.roundedBorder)
                        .focused($fieldFocused)
                        .onChange(of: typed) { _, t in
                            // The last emoji typed wins (the emoji keyboard appends).
                            if let last = t.last, let icon = NotesIds.validIcon(String(last)) { choose(icon) }
                        }
                        .accessibilityHint("Any emoji from the emoji keyboard")
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 52), spacing: 8)], spacing: 8) {
                        ForEach(Self.choices, id: \.self) { e in
                            Button { choose(e) } label: {
                                Text(e).font(.largeTitle)
                                    .frame(maxWidth: .infinity, minHeight: 52)
                                    .background(e == current ? Color.accentColor.opacity(0.18) : Color(uiColor: .secondarySystemFill),
                                                in: .rect(cornerRadius: 12))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(e)
                            .accessibilityAddTraits(e == current ? .isSelected : [])
                        }
                    }
                    if current != nil {
                        Button("Remove Icon", systemImage: "xmark.circle", role: .destructive) { pick(nil); dismiss() }
                    }
                }
                .padding(20)
            }
            .navigationTitle("Change Icon")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }

    private func choose(_ e: String) {
        pick(e)
        dismiss()
    }
}

/// Move…: the Space's folders (outside the node's own subtree) and the top level.
struct NoteMoveSheet: View {
    let node: NoteNode
    let spaceId: String
    let move: (String?) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let allowed = Set(model.notes.moveTargets(for: node.id).map(\.id))
        NavigationStack {
            List {
                row(title: "Top Level", depth: 0, folder: nil, selected: node.parentId == nil)
                ForEach(flatten(model.notes.tree(spaceId: spaceId), depth: 0).filter { allowed.contains($0.node.id) }, id: \.node.id) { item in
                    row(title: item.node.shownTitle, depth: item.depth, folder: item.node, selected: node.parentId == item.node.id)
                }
            }
            .navigationTitle("Move “\(node.shownTitle)”")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }

    private func row(title: String, depth: Int, folder: NoteNode?, selected: Bool) -> some View {
        Button {
            move(folder?.id)
            dismiss()
        } label: {
            HStack(spacing: 10) {
                if let folder { NoteGlyph(node: folder, tint: model.theme(for: spaceId).accent) } else {
                    Image(systemName: "tray.full").frame(width: 28).foregroundStyle(model.theme(for: spaceId).accent)
                }
                Text(title).foregroundStyle(.primary)
                Spacer()
                if selected { Image(systemName: "checkmark").foregroundStyle(.tint) }
            }
            .padding(.leading, CGFloat(depth) * 18)
        }
        .accessibilityLabel(selected ? "\(title), current location" : title)
    }

    private func flatten(_ items: [NoteTreeItem], depth: Int) -> [(node: NoteNode, depth: Int)] {
        items.flatMap { i -> [(node: NoteNode, depth: Int)] in
            guard let children = i.children else { return [] }
            return [(i.node, depth)] + flatten(children, depth: depth + 1)
        }
    }
}
