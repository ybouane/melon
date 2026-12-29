import SwiftUI
import MelonKit

/// Change Icon: search every emoji by name or browse by category (recent picks first), a random one, or Remove Icon
/// for the default glyph. Typing an emoji from the emoji keyboard in the search field picks it too.
struct NoteIconPicker: View {
    let current: String?
    let isFolder: Bool
    let pick: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var recent = EmojiCatalog.recent

    private let columns = [GridItem(.adaptive(minimum: 44, maximum: 56), spacing: 4)]

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14, pinnedViews: [.sectionHeaders]) {
                        if query.trimmingCharacters(in: .whitespaces).isEmpty {
                            if !recent.isEmpty { section(L("Recent"), id: "Recent", recent) }
                            ForEach(EmojiCatalog.groups) { g in section(g.name, id: g.name, g.emoji.map(\.e)) }
                        } else {
                            let hits = EmojiCatalog.search(query)
                            if hits.isEmpty {
                                ContentUnavailableView.search(text: query).padding(.top, 40)
                            } else {
                                section(LN(hits.count, "{count} Match", "{count} Matches"), id: "Results", hits)
                            }
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 12)
                }
                .background(Color(uiColor: .systemBackground))
                .safeAreaInset(edge: .top, spacing: 0) {
                    if query.isEmpty { categoryBar(proxy) }
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: L("Search emoji"))
            .onChange(of: query) { _, t in
                // An emoji typed from the emoji keyboard picks it.
                if !t.contains(where: \.isLetter), let last = t.last, let icon = NotesIds.validIcon(String(last)) { choose(icon) }
            }
            .navigationTitle(L("Change Icon"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L("Cancel")) { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Button(L("Random Emoji"), systemImage: "shuffle") {
                            if let e = EmojiCatalog.groups.randomElement()?.emoji.randomElement()?.e { choose(e) }
                        }
                        if current != nil {
                            Button(L("Remove Icon"), systemImage: "xmark.circle", role: .destructive) { pick(nil); dismiss() }
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                    }
                    .accessibilityLabel(L("More"))
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: .systemBackground))
    }

    private func section(_ title: String, id: String, _ emoji: [String]) -> some View {
        Section {
            LazyVGrid(columns: columns, spacing: 4) {
                ForEach(emoji, id: \.self) { e in
                    Button { choose(e) } label: {
                        Text(e).font(.system(size: 30))
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .background(e == current ? Color.accentColor.opacity(0.18) : .clear, in: .rect(cornerRadius: 10, style: .continuous))
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(EmojiCatalog.names[e] ?? e)
                    .accessibilityAddTraits(e == current ? .isSelected : [])
                }
            }
        } header: {
            Text(title).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 6)
                .background(Color(uiColor: .systemBackground))
                .id(id)
        }
    }

    private func categoryBar(_ proxy: ScrollViewProxy) -> some View {
        HStack(spacing: 0) {
            let tabs = (recent.isEmpty ? [] : [(L("Recent"), "clock")]) + EmojiCatalog.groups.map { ($0.name, $0.symbol) }
            ForEach(tabs, id: \.0) { t in
                Button {
                    withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(t.0, anchor: .top) }
                } label: {
                    Image(systemName: t.1).font(.system(size: 15, weight: .medium)).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(t.0)
            }
        }
        .padding(.horizontal, 8)
        .background(Color(uiColor: .systemBackground))
        .overlay(alignment: .bottom) { Divider() }
    }

    private func choose(_ e: String) {
        EmojiCatalog.remember(e)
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
        NavigationStack {
            List {
                row(title: L("Top Level"), depth: 0, folder: nil, selected: node.parentId == nil)
                ForEach(model.notes.moveRows(for: node, spaceId: spaceId), id: \.node.id) { item in
                    row(title: item.node.shownTitle, depth: item.depth, folder: item.node, selected: node.parentId == item.node.id)
                }
            }
            .navigationTitle(L("Move “{shownTitle}”", ["shownTitle": node.shownTitle]))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("Cancel")) { dismiss() } } }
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
        .accessibilityLabel(selected ? L("{title}, current location", ["title": title]) : title)
    }
}
