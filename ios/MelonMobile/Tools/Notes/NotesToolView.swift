import SwiftUI
import MelonKit

struct NoteSummary: Codable, Hashable, Identifiable {
    var id: String
    var path: String
    var title: String
    var links: [String]
    var mtime: Double?
}

/// The Space's notes (Markdown files in its attached note folders), via notes.list / notes.read / notes.write.
struct NotesToolView: View {
    let ctx: ToolContext
    @State private var notes: [NoteSummary]?
    @State private var error: String?
    @State private var query = ""
    @State private var creating = false
    @State private var newTitle = ""

    var body: some View {
        List {
            ForEach(filtered) { n in
                NavigationLink(value: n) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(n.title).lineLimit(1)
                        Text(subtitle(n))
                            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
            }
        }
        .overlay {
            if notes == nil, error == nil { ProgressView() }
            else if let error { StateView(symbol: "note.text", title: "Can't Load Notes", message: error, actionTitle: "Try Again") { Task { await load() } } }
            else if filtered.isEmpty {
                ContentUnavailableView(query.isEmpty ? "No Notes" : "No Matches", systemImage: "note.text",
                                       description: Text(query.isEmpty ? "Attach a notes folder to this Space on your computer." : ""))
            }
        }
        .searchable(text: $query, prompt: "Search notes")
        .refreshable { await load() }
        .navigationDestination(for: NoteSummary.self) { NoteEditor(ctx: ctx, note: $0) }
        .toolbar {
            ToolbarItem(placement: .bottomBar) {
                Button { newTitle = ""; creating = true } label: { Label("New Note", systemImage: "square.and.pencil").labelStyle(.titleAndIcon) }
                    .disabled(folder == nil)
            }
        }
        .alert("New Note", isPresented: $creating) {
            TextField("Title", text: $newTitle)
            Button("Create") { Task { await create() } }
            Button("Cancel", role: .cancel) {}
        }
        .task { await load() }
        .task {
            for await e in ctx.session.events() where (e.name == "notes.changed" && e.payload["spaceId"]?.string == ctx.spaceId) || e.name == "melon.resync" {
                await load()
            }
        }
    }

    /// When it was last edited, and the folder it's in.
    private func subtitle(_ n: NoteSummary) -> String {
        let folder = ((n.path as NSString).deletingLastPathComponent as NSString).lastPathComponent
        guard let ms = n.mtime else { return folder }
        let edited = Date(timeIntervalSince1970: ms / 1000).formatted(.relative(presentation: .named))
        return folder.isEmpty ? edited : "\(edited) · \(folder)"
    }

    private var filtered: [NoteSummary] {
        let list = (notes ?? []).sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        return query.isEmpty ? list : list.filter { $0.title.localizedCaseInsensitiveContains(query) }
    }

    /// New notes go into the folder of the existing ones (the Space's first notes folder).
    private var folder: String? { notes?.first.map { ($0.path as NSString).deletingLastPathComponent } }

    private func load() async {
        do {
            notes = try await ctx.session.call("notes.list", ["spaceId": .string(ctx.spaceId)]).decode([NoteSummary].self)
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func create() async {
        let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let folder, !title.isEmpty else { return }
        let safe = title.replacingOccurrences(of: "/", with: "-")
        let path = (folder as NSString).appendingPathComponent("\(safe).md")
        do {
            _ = try await ctx.session.call("notes.write", ["spaceId": .string(ctx.spaceId), "path": .string(path), "content": .string("# \(title)\n\n")])
            await load()
        } catch { self.error = error.localizedDescription }
    }
}

private struct NoteEditor: View {
    let ctx: ToolContext
    let note: NoteSummary
    @State private var text = ""
    @State private var saved = ""
    @State private var loaded = false
    @State private var error: String?
    @State private var preview = true

    var body: some View {
        Group {
            if !loaded { ProgressView() }
            else if preview {
                ScrollView {
                    MarkdownText(text)
                        .padding()
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                TextEditor(text: $text)
                    .font(.body.monospaced())
                    .padding(.horizontal, 8)
            }
        }
        .navigationTitle(note.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button(preview ? "Edit" : "Done") {
                    if !preview { Task { await save() } }
                    preview.toggle()
                }
            }
        }
        .alert("Notes", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) { Button("OK", role: .cancel) {} } message: { Text(error ?? "") }
        .task {
            do {
                text = try await ctx.session.call("notes.read", ["spaceId": .string(ctx.spaceId), "path": .string(note.path)])["content"]?.string ?? ""
                saved = text
            } catch { self.error = error.localizedDescription }
            loaded = true
        }
        .onDisappear { if text != saved { Task { await save() } } }
    }

    private func save() async {
        guard text != saved else { return }
        do {
            _ = try await ctx.session.call("notes.write", ["spaceId": .string(ctx.spaceId), "path": .string(note.path), "content": .string(text)])
            saved = text
        } catch { self.error = error.localizedDescription }
    }
}

/// Block-level Markdown: headings, lists, quotes and code fences as their own views, inline styles through
/// AttributedString(markdown:). Used by Notes and the agent's messages.
struct MarkdownText: View {
    let source: String
    init(_ source: String) { self.source = source }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(Self.blocks(source).enumerated()), id: \.offset) { _, b in
                switch b {
                case .heading(let level, let s):
                    inline(s).font(level == 1 ? .title2.bold() : (level == 2 ? .title3.bold() : .headline))
                        .accessibilityAddTraits(.isHeader)
                case .paragraph(let s):
                    inline(s)
                case .bullet(let s, let marker):
                    HStack(alignment: .firstTextBaseline, spacing: 6) { Text(marker).foregroundStyle(.secondary); inline(s) }
                case .quote(let s):
                    inline(s).foregroundStyle(.secondary).padding(.leading, 10)
                        .overlay(alignment: .leading) { Capsule().fill(.secondary.opacity(0.5)).frame(width: 3) }
                case .code(let s):
                    ScrollView(.horizontal) {
                        Text(s).font(.system(.footnote, design: .monospaced)).padding(10).fixedSize()
                    }
                    .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 10))
                }
            }
        }
        .textSelection(.enabled)
    }

    private func inline(_ s: String) -> Text {
        let a = (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(s)
        return Text(a)
    }

    enum Block { case heading(Int, String), paragraph(String), bullet(String, String), quote(String), code(String) }

    static func blocks(_ src: String) -> [Block] {
        var out: [Block] = []
        var para: [String] = []
        var code: [String]? = nil
        func flush() { if !para.isEmpty { out.append(.paragraph(para.joined(separator: "\n"))); para = [] } }
        for raw in src.components(separatedBy: "\n") {
            let line = raw
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("```") {
                if let c = code { out.append(.code(c.joined(separator: "\n"))); code = nil } else { flush(); code = [] }
                continue
            }
            if code != nil { code!.append(line); continue }
            if t.isEmpty { flush(); continue }
            if t.hasPrefix("#") {
                let level = t.prefix(while: { $0 == "#" }).count
                if level <= 6, t.dropFirst(level).first == " " { flush(); out.append(.heading(level, String(t.dropFirst(level + 1)))); continue }
            }
            if t.hasPrefix("- ") || t.hasPrefix("* ") || t.hasPrefix("+ ") {
                flush(); out.append(.bullet(String(t.dropFirst(2)), "•")); continue
            }
            if let dot = t.firstIndex(of: "."), t[..<dot].allSatisfy(\.isNumber), !t[..<dot].isEmpty, t[t.index(after: dot)...].hasPrefix(" ") {
                flush(); out.append(.bullet(String(t[t.index(dot, offsetBy: 2)...]), String(t[...dot]))); continue
            }
            if t.hasPrefix(">") { flush(); out.append(.quote(String(t.dropFirst()).trimmingCharacters(in: .whitespaces))); continue }
            para.append(line)
        }
        if let c = code { out.append(.code(c.joined(separator: "\n"))) }
        flush()
        return out
    }
}
