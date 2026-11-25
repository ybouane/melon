import SwiftUI
import MelonKit

/// Every emoji with its name and category (Unicode's names and groups, from `unicode-emoji-json`, MIT; the same file as
/// the Mac's picker), for searching by name.
enum EmojiCatalog {
    struct Group: Identifiable { let name: String; let symbol: String; let emoji: [(e: String, name: String)]; var id: String { name } }

    static let groups: [Group] = {
        let symbols = ["Smileys": "face.smiling", "People": "hand.wave", "Nature": "leaf", "Food": "fork.knife", "Travel": "car",
                       "Activities": "soccerball", "Objects": "lightbulb", "Symbols": "heart", "Flags": "flag"]
        guard let url = Bundle.main.url(forResource: "emoji-data", withExtension: "json"), let data = try? Data(contentsOf: url),
              let raw = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }
        return raw.compactMap { g in
            guard let name = g["group"] as? String, let list = g["emoji"] as? [[String]] else { return nil }
            return Group(name: name, symbol: symbols[name] ?? "circle", emoji: list.compactMap { $0.count == 2 ? ($0[0], $0[1]) : nil })
        }
    }()
    static let names: [String: String] = Dictionary(groups.flatMap { $0.emoji.map { ($0.e, $0.name) } }, uniquingKeysWith: { a, _ in a })

    /// Emoji whose name has a word starting with every word typed; the closest names first.
    static func search(_ query: String) -> [String] {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        guard !words.isEmpty else { return [] }
        let q = words.joined(separator: " ")
        var hits: [(e: String, rank: Int, at: Int)] = []
        for g in groups {
            for (e, raw) in g.emoji {
                let name = raw.lowercased()
                let parts = name.split(whereSeparator: { " :,-".contains($0) }).map(String.init)
                guard words.allSatisfy({ w in parts.contains { $0.hasPrefix(w) } }) else { continue }
                let rank = name == q ? 0 : (parts.contains(q) && parts.count <= 2) ? 1 : name.hasPrefix(q) ? 2 : parts.contains(words[0]) ? 3 : 4
                hits.append((e, rank, hits.count))
            }
        }
        return hits.sorted { ($0.rank, $0.at) < ($1.rank, $1.at) }.map(\.e)
    }

    private static let recentKey = "melon.notes.recentEmoji"
    static var recent: [String] { Array((UserDefaults.standard.stringArray(forKey: recentKey) ?? []).prefix(16)) }
    static func remember(_ e: String) {
        UserDefaults.standard.set(Array(([e] + recent.filter { $0 != e }).prefix(16)), forKey: recentKey)
    }
}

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
                            if !recent.isEmpty { section("Recent", id: "Recent", recent) }
                            ForEach(EmojiCatalog.groups) { g in section(g.name, id: g.name, g.emoji.map(\.e)) }
                        } else {
                            let hits = EmojiCatalog.search(query)
                            if hits.isEmpty {
                                ContentUnavailableView.search(text: query).padding(.top, 40)
                            } else {
                                section("\(hits.count) Match\(hits.count == 1 ? "" : "es")", id: "Results", hits)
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
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search emoji")
            .onChange(of: query) { _, t in
                // An emoji typed from the emoji keyboard picks it.
                if !t.contains(where: \.isLetter), let last = t.last, let icon = NotesIds.validIcon(String(last)) { choose(icon) }
            }
            .navigationTitle("Change Icon")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Button("Random Emoji", systemImage: "shuffle") {
                            if let e = EmojiCatalog.groups.randomElement()?.emoji.randomElement()?.e { choose(e) }
                        }
                        if current != nil {
                            Button("Remove Icon", systemImage: "xmark.circle", role: .destructive) { pick(nil); dismiss() }
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                    }
                    .accessibilityLabel("More")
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
            let tabs = (recent.isEmpty ? [] : [("Recent", "clock")]) + EmojiCatalog.groups.map { ($0.name, $0.symbol) }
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
