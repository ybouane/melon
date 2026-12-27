import SwiftUI
import MelonKit

/// Searching inside the files of a folder: the options and what has been found.
@Observable @MainActor
final class ContentSearchModel {
    let ctx: ToolContext
    let dir: String
    var options = ContentSearchModel.kept { didSet { ContentSearchModel.kept = options } }
    private(set) var files: [FsGrepFile] = []
    private(set) var state: FsGrepState?
    private(set) var types: [FsFileType] = []
    var closed: Set<String> = []
    /// What `files` answers: the same search isn't run again on coming back from a file.
    @ObservationIgnored private var answered: Request?
    /// The options stay from one folder to the next.
    private static var kept = FsGrepOptions()

    struct Request: Hashable {
        var query: String
        var options: FsGrepOptions
    }

    init(ctx: ToolContext, dir: String) {
        self.ctx = ctx
        self.dir = dir
    }

    func loadTypes() async {
        types = (try? await ctx.session.searchTypes(spaceId: ctx.spaceId, dir: dir)) ?? types
    }

    /// Ask until the computer has looked everywhere. Cancelling the task (a new query, leaving) stops it there too.
    func search(_ query: String) async {
        let request = Request(query: query, options: options)
        if request == answered { return }
        if query.trimmingCharacters(in: .whitespaces).isEmpty {
            (files, state, answered) = ([], nil, nil)
            return
        }
        let id = "grep-" + UUID().uuidString
        var finished = false
        do {
            try await Task.sleep(for: .milliseconds(250))
            var from = 0
            while !finished {
                let r = try await ctx.session.searchGrep(spaceId: ctx.spaceId, dir: dir, query: query, options: request.options, id: id, from: from)
                try Task.checkCancellation()
                // The first answer replaces the results of the search before; later ones add to them.
                if from == 0 { files = []; closed = [] }
                FsGrepFile.add(r.matches, to: &files)
                from += r.matches.count
                state = r
                finished = r.done
            }
            answered = request
        } catch {
            if !Task.isCancelled {
                files = []
                let text = error.localizedDescription
                state = FsGrepState(failed: text.contains("no handler") ? "Update Melon on \(ctx.computer) to search inside files." : text)
            }
        }
        if !finished {
            let (session, spaceId) = (ctx.session, ctx.spaceId)
            Task { await session.searchGrepStop(spaceId: spaceId, id: id) }
        }
    }

    var summary: String {
        guard let s = state else { return "Searching…" }
        if let e = s.error { return e }
        if s.total == 0 { return s.done ? "No results" : "Searching…" }
        let found = "\(s.total.formatted()) \(s.total == 1 ? "line" : "lines") in \(s.files.formatted()) \(s.files == 1 ? "file" : "files")"
        if !s.done { return "\(found) · still searching…" }
        return s.truncated ? "\(found) · too many to show them all" : found
    }
}

/// The filter rows and the matching lines, as sections of the folder's list.
struct ContentSearchSections: View {
    @Bindable var model: ContentSearchModel
    @State private var folders = false

    var body: some View {
        Section {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    chip("Aa", "Match case", $model.options.caseSensitive)
                    chip("ab", "Whole word", $model.options.word)
                    chip(".*", "Regular expression", $model.options.regex)
                    typeMenu
                    Button { folders.toggle() } label: { Label("Folders", systemImage: folders ? "chevron.up" : "chevron.down") }
                        .buttonStyle(.bordered)
                        .tint(model.options.include.isEmpty && model.options.exclude.isEmpty && !model.options.ignored ? .secondary : .accentColor)
                }
                .font(.footnote)
            }
            if folders {
                TextField("Only in: src, *.test.ts", text: $model.options.include)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                TextField("Leave out: dist, *.min.js", text: $model.options.exclude)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Toggle("Ignored files", isOn: $model.options.ignored)
            }
        } footer: {
            Text(model.summary)
        }
        ForEach(model.files) { file in
            Section {
                if !model.closed.contains(file.path) {
                    ForEach(file.matches, id: \.line) { m in
                        NavigationLink(value: FsFile(path: file.path, line: m.line)) { row(m) }
                            .contextMenu {
                                Button("Copy Line", systemImage: "doc.on.doc") { UIPasteboard.general.string = m.text }
                                Button("Copy Path", systemImage: "link") { UIPasteboard.general.string = file.path }
                            }
                    }
                }
            } header: { header(file) }
        }
    }

    private func chip(_ text: String, _ label: String, _ on: Binding<Bool>) -> some View {
        Button { on.wrappedValue.toggle() } label: { Text(text).monospaced() }
            .buttonStyle(.bordered)
            .tint(on.wrappedValue ? .accentColor : .secondary)
            .accessibilityLabel(label)
            .accessibilityAddTraits(on.wrappedValue ? .isSelected : [])
    }

    private var typeMenu: some View {
        let picked = model.options.types
        return Menu {
            Button("All Types") { model.options.types = [] }
            ForEach(model.types, id: \.ext) { t in
                Toggle(".\(t.ext) (\(t.count))", isOn: Binding(
                    get: { picked.contains(t.ext) },
                    set: { on in if on { model.options.types.insert(t.ext) } else { model.options.types.remove(t.ext) } }))
            }
        } label: {
            Label(picked.isEmpty ? "All types" : picked.sorted().map { ".\($0)" }.joined(separator: " "), systemImage: "chevron.up.chevron.down")
        }
        .menuActionDismissBehavior(.disabled)
        .buttonStyle(.bordered)
        .tint(picked.isEmpty ? .secondary : .accentColor)
        .task { await model.loadTypes() }
    }

    private func header(_ file: FsGrepFile) -> some View {
        let name = (file.path as NSString).lastPathComponent
        var inside = (file.path as NSString).deletingLastPathComponent
        if inside == model.dir { inside = "" }
        else if !model.dir.isEmpty, inside.hasPrefix(model.dir + "/") { inside = String(inside.dropFirst(model.dir.count + 1)) }
        let closed = model.closed.contains(file.path)
        return Button {
            if closed { model.closed.remove(file.path) } else { model.closed.insert(file.path) }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: closed ? "chevron.right" : "chevron.down").frame(width: 12)
                Text(name).fontWeight(.semibold).foregroundStyle(.primary)
                Text(inside).lineLimit(1).truncationMode(.head)
                Spacer(minLength: 4)
                Text("\(file.matches.count)")
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .textCase(nil)
    }

    private func row(_ m: FsGrepState.Match) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("\(m.line)").foregroundStyle(.tertiary).frame(minWidth: 28, alignment: .trailing)
            Text(marked(m)).lineLimit(2)
        }
        .font(.system(.footnote, design: .monospaced))
    }

    private func marked(_ m: FsGrepState.Match) -> AttributedString {
        let cut = m.column > 1 && m.ranges.first?.first == 0
        var out = AttributedString(cut ? "…" + m.text : m.text)
        let shift = cut ? 1 : 0
        let length = (m.text as NSString).length
        for r in m.ranges where r.count == 2 && r[0] >= 0 && r[1] > r[0] && r[1] <= length {
            let range = NSRange(location: r[0] + shift, length: r[1] - r[0])
            if let found = Range(range, in: out) {
                out[found].backgroundColor = .yellow.opacity(0.35)
                out[found].inlinePresentationIntent = .stronglyEmphasized
            }
        }
        return out
    }
}
