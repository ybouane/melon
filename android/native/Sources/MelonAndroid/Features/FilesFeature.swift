import Foundation
import MelonKit
import Observation

/// The Swift side of the files tool and editor: its topics and actions. The logic is the iPhone's own (`FolderModel`,
/// `FileEditorModel`, `FileActions`); this file says what Compose shows of them and passes its taps on.

// MARK: - Platform pieces the shared models call

/// iOS's picked documents must be opened for reading; Kotlin has already copied them into the app.
extension URL {
    func startAccessingSecurityScopedResource() -> Bool { false }
    func stopAccessingSecurityScopedResource() {}
}

/// "Save to Photos": Kotlin adds the file to the device's gallery.
enum PhotoSaver {
    private struct Save: Encodable { var path: String; var video: Bool }

    static func save(_ url: URL, isVideo: Bool) async throws {
        let _: Bool = try await Bridge.ask("files.saveMedia", Save(path: url.path, video: isVideo))
    }
}

// MARK: - Screens

/// What the screens on show hold, by key. One is kept a moment after it is closed, so a layout change (a tablet turned,
/// a window resized) finds it again.
@Observable
final class ScreenStore<Screen: AnyObject> {
    private(set) var screens: [String: Screen] = [:]
    @ObservationIgnored private var closing: [String: Task<Void, Never>] = [:]

    subscript(_ key: String) -> Screen? { screens[key] }

    func open(_ key: String, make: () -> Screen?) {
        closing.removeValue(forKey: key)?.cancel()
        if screens[key] == nil { screens[key] = make() }
    }

    func close(_ key: String, _ end: @escaping @MainActor (Screen) -> Void) {
        closing[key]?.cancel()
        closing[key] = Task {
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            closing[key] = nil
            if let s = screens.removeValue(forKey: key) { end(s) }
        }
    }
}

/// `onChange` each time what `read` reads becomes something else, until `alive` says no.
@MainActor
func observeChanges<Value: Equatable>(_ read: @escaping @MainActor () -> Value, alive: @escaping @MainActor () -> Bool,
                                      onChange: @escaping @MainActor () -> Void) {
    let was = withObservationTracking { read() } onChange: {
        Task { @MainActor in
            guard alive() else { return }
            observeChanges(read, alive: alive, onChange: onChange)
        }
    }
    _ = was
}

/// One Files tool: the folder it shows.
@Observable
final class FilesScreen {
    let ctx: ToolContext
    private(set) var folder: FolderModel
    private(set) var goingUp = false
    @ObservationIgnored private var listening: Task<Void, Never>?
    @ObservationIgnored private var searching: Task<Void, Never>?
    @ObservationIgnored private var searched = ""
    @ObservationIgnored private var changes = 0
    /// Searching inside the files rather than their names (iOS's second search scope).
    private(set) var inFiles = false
    private(set) var contents: ContentSearchModel
    @ObservationIgnored private var grepping: Task<Void, Never>?
    @ObservationIgnored private var grepped: ContentSearchModel.Request?

    init(ctx: ToolContext) {
        self.ctx = ctx
        // The folder the desktop Files tab shows.
        let dir = ctx.tab.toolParam("dir").map(FsPaths.folder) ?? ""
        folder = FolderModel(ctx: ctx, dir: dir)
        contents = ContentSearchModel(ctx: ctx, dir: dir)
        start()
    }

    func show(_ dir: String, up: Bool) {
        guard dir != folder.dir else { return }
        stop()
        goingUp = up
        folder = FolderModel(ctx: ctx, dir: dir)
        contents = ContentSearchModel(ctx: ctx, dir: dir)
        inFiles = false
        start()
    }

    func setQuery(_ q: String) {
        guard folder.query != q else { return }
        folder.query = q
        search()
        grep()
    }

    func setInFiles(_ on: Bool) {
        guard inFiles != on else { return }
        inFiles = on
        // Back to names, the query may have changed meanwhile.
        searched = ""
        search()
        grep()
    }

    func setOptions(_ options: FsGrepOptions) {
        guard contents.options != options else { return }
        contents.options = options
        grep()
    }

    /// Search inside the files while that is what is asked for; a new query or filter stops the search before.
    private func grep() {
        let request = inFiles ? ContentSearchModel.Request(query: folder.query, options: contents.options) : nil
        guard request != grepped else { return }
        grepped = request
        grepping?.cancel()
        guard let request else { return }
        let contents = contents
        grepping = Task { await contents.search(request.query) }
    }

    /// The search runs again when the query or the run changes (a rename or delete starts it over).
    private func search() {
        guard !inFiles else { return }
        let key = "\(folder.searchRun) \(folder.query)"
        guard key != searched else { return }
        searched = key
        searching?.cancel()
        let folder = folder
        searching = Task { await folder.search() }
    }

    private func start() {
        let folder = folder
        Task { await folder.load() }
        listening = Task { await folder.listen() }
        searched = "\(folder.searchRun) \(folder.query)"
        changes = folder.actions.changed
        observeChanges({ [folder] in "\(folder.searchRun) \(folder.actions.changed)" }, alive: { [weak self] in self?.folder === folder }) { [weak self] in
            guard let self else { return }
            search()
            if changes != folder.actions.changed {
                changes = folder.actions.changed
                Task { await folder.load() }
            }
        }
    }

    func stop() {
        listening?.cancel()
        searching?.cancel()
        grepping?.cancel()
        grepped = nil
        folder.stopSearch()
    }
}

/// How this device shows a file: Kotlin has the pictures and the player, so here it is only what it can.
final class FilePlayback: FilePresenter {
    private static let playable: Set<String> = ["mp4", "m4v", "mov", "webm", "mkv", "avi", "3gp", "mpg", "mpeg",
                                               "mp3", "m4a", "aac", "wav", "flac", "ogg", "oga", "opus"]

    func startStreaming(_ file: RemoteFile, session: RemoteSession) async -> Bool {
        let ext = (file.name as NSString).pathExtension.lowercased()
        guard file.size > 0, ext.isEmpty || Self.playable.contains(ext) else { return false }
        // An older Melon can't read ranges: the file is copied over first.
        return (try? await FileDownloader(session: session).range(file, offset: 0, length: 1)) != nil
    }

    func prepare(_ url: URL, kind: FilePreviewKind) async -> (preview: Bool, kind: FilePreviewKind) {
        switch kind {
        case .image, .svg, .pdf, .video, .audio: (true, kind)
        case .text: (true, kind)   // Too big to edit: read only.
        case .document, .archive, .binary: (false, kind)
        }
    }
}

/// The code editor's text as Swift follows it, to color it as iOS does (the same tokenizer).
final class CodeDocument {
    let contentID: Int
    let text: NSMutableString
    let syntax: SyntaxDocument
    private(set) var ready = false
    /// An edit didn't fit what is held here: Kotlin sends the whole text again.
    var stale = false

    init(_ content: String, language: SyntaxLanguage, contentID: Int) {
        self.contentID = contentID
        text = NSMutableString(string: content)
        syntax = SyntaxDocument(language: language)
        parse(Array(content.utf16))
    }

    private func parse(_ units: [UInt16]) {
        let version = syntax.version
        let language = syntax.highlighter.language
        Task {
            let snapshot = await Task.detached(priority: .userInitiated) { SyntaxDocument.parse(units, language: language) }.value
            if syntax.adopt(snapshot, ifVersion: version) { ready = true }
            else { parse(Array((text as String).utf16)) }   // Edited while lexing.
        }
    }

    /// Replace `before` UTF-16 units at `start` with `new`; `length` is what the whole text then measures.
    func edit(start: Int, before: Int, new: String, length: Int) {
        let added = new.utf16.count
        guard start >= 0, before >= 0, start + before <= text.length, text.length - before + added == length else {
            stale = true
            return
        }
        text.replaceCharacters(in: NSRange(location: start, length: before), with: new)
        syntax.noteEdit(in: text, editedRange: NSRange(location: start, length: added), changeInLength: added - before)
        syntax.reparse(text)
    }
}

/// One open file.
@Observable
final class FileScreen {
    let model: FileEditorModel
    @ObservationIgnored let playback = FilePlayback()
    @ObservationIgnored var code: CodeDocument?
    @ObservationIgnored var stream: StreamPieces?

    init(ctx: ToolContext, path: String, fallbacks: [String]) {
        model = FileEditorModel(ctx: ctx, path: path, fallbacks: fallbacks)
        model.presenter = playback
        Task { await model.load() }
    }

    func document() -> CodeDocument {
        if let code, code.contentID == model.contentID, code.syntax.highlighter.language == model.language { return code }
        let new = CodeDocument(model.content, language: model.language, contentID: model.contentID)
        code = new
        return new
    }

    func pieces() -> StreamPieces? {
        if let stream, stream.file == model.file { return stream }
        stream = model.file.map { StreamPieces(file: $0, session: model.ctx.session) }
        return stream
    }
}

/// The editor's two switches, kept as iOS keeps them.
@Observable
final class EditorOptions {
    static let shared = EditorOptions()
    var wraps: Bool { didSet { UserDefaults.standard.set(wraps, forKey: "files.wrapLines") } }
    var lineNumbers: Bool { didSet { UserDefaults.standard.set(lineNumbers, forKey: "files.lineNumbers") } }

    private init() {
        wraps = UserDefaults.standard.object(forKey: "files.wrapLines") as? Bool ?? true
        lineNumbers = UserDefaults.standard.object(forKey: "files.lineNumbers") as? Bool ?? true
    }
}

// MARK: - What Compose is shown

struct FileRowState: Encodable {
    var path: String
    var name: String
    var isDirectory: Bool
    var symbol: String
    var size: String?
    var git: String?
    var removing = false
    /// A search result's folder.
    var inside: String?
    var photos = false
    var deleteWarning = ""
}

struct TransferState: Encodable {
    var title: String
    var fraction: Double
    /// The size isn't known.
    var indeterminate: Bool
    var detail: String
}

struct HandoffState: Encodable {
    var path: String
    var name: String
}

/// What a folder's or a file's `FileActions` shows.
struct ActionsState: Encodable {
    var transfer: TransferState?
    var message: String?
    var export: HandoffState?
    var share: HandoffState?

    init(_ a: FileActions, message: String? = nil) {
        transfer = a.transfer.map { t in
            TransferState(title: t.title, fraction: t.total > 0 ? min(1, Double(t.done) / Double(t.total)) : 0,
                          indeterminate: t.total <= 0,
                          detail: t.total > 0 ? L("{received} of {total}", ["received": fileSize(t.done), "total": fileSize(t.total)]) : fileSize(t.done))
        }
        self.message = a.message ?? message
        export = a.exportURL.map { HandoffState(path: $0.url.path, name: $0.url.lastPathComponent) }
        share = a.shareURL.map { HandoffState(path: $0.url.path, name: $0.url.lastPathComponent) }
    }
}

func fileSize(_ n: Int64) -> String { L10n.bytes(n) }

/// The search inside files: its filters and what has been found.
struct GrepState: Encodable {
    struct Match: Encodable { var line: Int; var column: Int; var text: String; var ranges: [[Int]] }
    struct File: Encodable { var path: String; var name: String; var inside: String; var count: Int; var closed: Bool; var matches: [Match] }
    struct FileType: Encodable { var ext: String; var count: Int; var on: Bool }

    var summary: String
    var files: [File]
    var types: [FileType]
    var caseSensitive: Bool
    var word: Bool
    var regex: Bool
    var ignored: Bool
    var include: String
    var exclude: String

    init(_ m: ContentSearchModel) {
        summary = m.summary
        files = m.files.map { f in
            var inside = (f.path as NSString).deletingLastPathComponent
            if inside == m.dir { inside = "" }
            else if !m.dir.isEmpty, inside.hasPrefix(m.dir + "/") { inside = String(inside.dropFirst(m.dir.count + 1)) }
            let closed = m.closed.contains(f.path)
            return File(path: f.path, name: (f.path as NSString).lastPathComponent, inside: inside, count: f.matches.count, closed: closed,
                        matches: closed ? [] : f.matches.map { Match(line: $0.line, column: $0.column, text: $0.text, ranges: $0.ranges) })
        }
        types = m.types.map { FileType(ext: $0.ext, count: $0.count, on: m.options.types.contains($0.ext)) }
        let o = m.options
        (caseSensitive, word, regex, ignored, include, exclude) = (o.caseSensitive, o.word, o.regex, o.ignored, o.include, o.exclude)
    }
}

private struct FolderState: Encodable {
    var dir: String
    var title: String
    var canUp: Bool
    var goingUp: Bool
    var loading: Bool
    var error: String?
    /// What was listed before stays up under the error (the connection dropped).
    var keepsListing = false
    var rows: [FileRowState]
    var empty: Bool
    var canAdd: Bool
    var query: String
    var searching: Bool
    var results: [FileRowState]
    var summary: String?
    /// Still looking and nothing found yet.
    var searchProgress: String?
    var searchError: String?
    var noMatch: Bool
    var computer: String
    var actions: ActionsState
    /// Searching inside files is picked; `grep` once there is something to look for.
    var inFiles = false
    var grep: GrepState?
}

private struct FileState: Encodable {
    struct Suggestion: Encodable { var path: String; var name: String; var folder: String; var symbol: String }

    var path: String
    var name: String
    var computer: String
    /// "loading", "text", "confirm", "downloading", "preview", "streaming", "noPreview", "missing" or "failed".
    var phase: String
    var why: String?
    var symbol: String
    var size: String
    var bytes: Double
    var received: Double
    var progress: String
    /// The device's copy of a previewed file.
    var local: String?
    var kind: String
    var isMarkdown: Bool
    var isHTML: Bool
    var lossy: Bool
    var saving: Bool
    var conflict: Bool
    var contentID: Int
    var suggestions: [Suggestion]?
    /// The bar offers Save or Share (not text).
    var canSave: Bool
    var canShowAsText: Bool
    var savesToPhotos: Bool
    var isVideo: Bool
    var wraps: Bool
    var lineNumbers: Bool
    var actions: ActionsState
}

private func kindName(_ kind: FilePreviewKind) -> String {
    switch kind {
    case .text: "text"
    case .image: "image"
    case .svg: "svg"
    case .video: "video"
    case .audio: "audio"
    case .pdf: "pdf"
    case .document: "document"
    case .archive: "archive"
    case .binary: "binary"
    }
}

/// A Markdown block for Compose, its inline styles as runs (the conversation's `InlineMarkdown`).
struct MarkdownBlockState: Encodable {
    struct Picture: Encodable { var alt: String; var src: String }

    var type: String
    var level = 0
    var runs: [MdRun]?
    /// A code block's text.
    var text = ""
    var marker = ""
    var done = false
    var images: [Picture]?
    var blocks: [MarkdownBlockState]?
    var language = ""
    /// Triples of UTF-16 start, length and token kind.
    var tokens: [Int]?
    var header: [[MdRun]]?
    var align: [String]?
    var rows: [[[MdRun]]]?

    init(_ b: MarkdownBlock) {
        switch b {
        case .heading(let l, let s): type = "heading"; level = l; runs = InlineMarkdown.runs(s)
        case .paragraph(let s):
            type = "paragraph"; runs = InlineMarkdown.runs(s)
            images = MarkdownDocument.images(s)?.map { Picture(alt: $0.alt, src: $0.src) }
        case let .listItem(depth, m, s):
            type = "item"; level = depth; runs = InlineMarkdown.runs(s)
            switch m {
            case .bullet: marker = "bullet"
            case .ordered(let n): marker = "ordered"; language = n
            case .task(let d): marker = "task"; done = d
            }
        case .quote(let inner): type = "quote"; blocks = inner.map(MarkdownBlockState.init)
        case let .code(name, code, _):
            type = "code"; text = code
            language = SyntaxLanguage.fence(name)?.title ?? name ?? L("Code")
            if let lang = SyntaxLanguage.fence(name), code.utf16.count < 60_000 {
                tokens = SyntaxHighlighter(language: lang).tokens(in: code).flatMap { [$0.location, $0.length, Int($0.kind.rawValue)] }
            }
        case .table(let t):
            type = "table"; header = t.header.map(InlineMarkdown.runs); rows = t.rows.map { $0.map(InlineMarkdown.runs) }
            align = t.alignments.map { switch $0 { case .leading: "start"; case .center: "center"; case .trailing: "end" } }
        case .rule: type = "rule"
        }
    }
}

// MARK: - Registration

enum FilesFeature {
    private static let tools = ScreenStore<FilesScreen>()
    private static let files = ScreenStore<FileScreen>()

    private struct Tab: Decodable { var tabId: String }
    private struct Key: Decodable { var key: String }

    private static func row(_ e: FsEntry, computer: String) -> FileRowState {
        FileRowState(path: e.path, name: e.name, isDirectory: e.isDirectory,
                     symbol: FileTypes.symbol(forPath: e.name, isDirectory: e.isDirectory),
                     size: e.isDirectory ? nil : e.size.map { fileSize(Int64($0)) },
                     git: e.git == "clean" ? nil : e.git,
                     photos: FileTypes.kind(forPath: e.name)?.savesToPhotos == true,
                     deleteWarning: FolderModel.deleteWarning(e, computer: computer))
    }

    private static func folderState(_ s: FilesScreen) -> FolderState {
        let m = s.folder
        let computer = s.ctx.computer
        let found = m.searching ? m.found : nil
        let listed = m.listed
        var out = FolderState(
            dir: m.dir, title: m.title, canUp: FsPaths.hasParent(m.dir) && !m.climbing, goingUp: s.goingUp,
            loading: m.entries == nil && m.error == nil, error: m.error,
            rows: listed.map { e in var r = row(e, computer: computer); r.removing = m.removing.contains(e.path); return r },
            empty: m.entries != nil && listed.isEmpty, canAdd: m.actions.transfer == nil && m.entries != nil,
            query: m.query, searching: m.searching, results: [], noMatch: false, computer: computer, actions: ActionsState(m.actions))
        out.keepsListing = m.keepsListing
        out.inFiles = s.inFiles
        guard m.searching else { return out }
        if s.inFiles {
            out.grep = GrepState(s.contents)
            return out
        }
        if let found, !found.hits.isEmpty {
            out.summary = m.summary(found)
            out.results = found.hits.map { hit in
                let (e, inside) = m.result(hit)
                var r = row(e, computer: computer)
                r.inside = inside
                return r
            }
        } else if let found, found.done {
            out.searchError = found.error
            out.noMatch = found.error == nil
        } else {
            out.searchProgress = FolderModel.searchProgress(found)
        }
        return out
    }

    private static func fileState(_ s: FileScreen) -> FileState {
        let m = s.model
        var phase = "loading", why: String?, local: String?, received: Int64 = 0
        switch m.phase {
        case .loading: phase = "loading"
        case .text: phase = "text"
        case .confirm: phase = "confirm"
        case .downloading(let n): phase = "downloading"; received = n
        case .preview(let url): phase = "preview"; local = url.path
        case .streaming: phase = "streaming"
        case .noPreview(let url): phase = "noPreview"; local = url.path
        case .missing: phase = "missing"
        case .failed(let w): phase = "failed"; why = w
        }
        let size = m.file?.size ?? 0
        return FileState(
            path: m.shownPath, name: m.name, computer: m.ctx.computer, phase: phase, why: why,
            symbol: FileTypes.symbol(forPath: m.shownPath, isDirectory: false), size: fileSize(size), bytes: Double(size),
            received: Double(received), progress: size > 0 ? L("{received} of {total}", ["received": fileSize(received), "total": fileSize(size)]) : fileSize(received),
            local: local, kind: kindName(m.kind),
            isMarkdown: m.isMarkdown, isHTML: m.isHTML, lossy: m.lossy, saving: m.saving, conflict: m.conflict, contentID: m.contentID,
            suggestions: m.suggestions?.map { p in
                let dir = (p as NSString).deletingLastPathComponent
                return .init(path: p, name: (p as NSString).lastPathComponent, folder: dir.isEmpty ? L("Space folder") : dir,
                             symbol: FileTypes.symbol(forPath: p, isDirectory: false))
            },
            canSave: m.saveSource != nil, canShowAsText: m.canShowAsText, savesToPhotos: m.kind.savesToPhotos,
            isVideo: m.kind == .video, wraps: EditorOptions.shared.wraps, lineNumbers: EditorOptions.shared.lineNumbers,
            actions: ActionsState(m.actions, message: m.message))
    }

    /// The `FileActions` an owner string names: "folder:<tab id>" or "file:<key>".
    private static func actions(_ owner: String) -> (actions: FileActions, ctx: ToolContext)? {
        if owner.hasPrefix("folder:") {
            return tools[String(owner.dropFirst(7))].map { ($0.folder.actions, $0.ctx) }
        }
        return files[String(owner.dropFirst(5))].map { ($0.model.actions, $0.model.ctx) }
    }

    static func register() {
        // Downloaded previews and the demo's notes belong in Android's cache folder, which the system may clear.
        setenv("XDG_CACHE_HOME", NSTemporaryDirectory(), 1)
        registerFolder()
        registerFile()
        registerCode()
        registerActions()
    }

    private static func registerFolder() {
        struct Path: Decodable { var tabId: String; var path: String; var up: Bool? }
        struct Query: Decodable { var tabId: String; var query: String }
        struct InFiles: Decodable { var tabId: String; var on: Bool }
        struct Fold: Decodable { var tabId: String; var path: String }
        struct Options: Decodable {
            var tabId: String
            var caseSensitive: Bool?, word: Bool?, regex: Bool?, ignored: Bool?
            var include: String?, exclude: String?, type: String?
        }
        struct Go: Decodable { var tabId: String; var typed: String }
        struct Name: Decodable { var tabId: String; var name: String; var path: String? }
        struct Upload: Decodable { var tabId: String; var paths: [String]; var error: String? }
        /// A file to push over the folder.
        struct Opened: Encodable { var file: String? }

        func follow(_ s: FilesScreen, _ to: FolderModel.Destination?) -> Opened {
            guard let to else { return Opened() }
            s.show(to.folder, up: to.up)
            return Opened(file: to.file)
        }
        func entry(_ s: FilesScreen, _ path: String) -> FsEntry? {
            s.folder.listed.first { $0.path == path }
                ?? s.folder.found?.hits.first { $0.path == path }.map { s.folder.result($0).entry }
        }

        Bridge.topic("files") { (p: Tab) in tools[p.tabId].map { folderState($0) } }
        Bridge.action("files.open") { (p: Tab) in
            tools.open(p.tabId) { ToolSessions.context(tabId: p.tabId).map { FilesScreen(ctx: $0) } }
        }
        Bridge.action("files.close") { (p: Tab) in tools.close(p.tabId) { $0.stop() } }
        Bridge.action("files.show") { (p: Path) in
            guard let s = tools[p.tabId] else { return }
            s.setQuery("")
            s.show(FsPaths.folder(p.path), up: p.up ?? false)
        }
        Bridge.action("files.search") { (p: Query) in tools[p.tabId]?.setQuery(p.query) }
        Bridge.action("files.inFiles") { (p: InFiles) in tools[p.tabId]?.setInFiles(p.on) }
        Bridge.action("files.grep.options") { (p: Options) in
            guard let s = tools[p.tabId] else { return }
            var o = s.contents.options
            o.caseSensitive = p.caseSensitive ?? o.caseSensitive
            o.word = p.word ?? o.word
            o.regex = p.regex ?? o.regex
            o.ignored = p.ignored ?? o.ignored
            o.include = p.include ?? o.include
            o.exclude = p.exclude ?? o.exclude
            // One type in or out; an empty one clears them.
            if let type = p.type {
                if type.isEmpty { o.types = [] } else if o.types.contains(type) { o.types.remove(type) } else { o.types.insert(type) }
            }
            s.setOptions(o)
        }
        Bridge.action("files.grep.types") { (p: Tab) in await tools[p.tabId]?.contents.loadTypes() }
        Bridge.action("files.grep.fold") { (p: Fold) in
            guard let c = tools[p.tabId]?.contents else { return }
            if c.closed.remove(p.path) == nil { c.closed.insert(p.path) }
        }
        Bridge.query("files.up") { (p: Tab) -> Opened in
            guard let s = tools[p.tabId] else { return Opened() }
            return follow(s, await s.folder.up())
        }
        Bridge.query("files.go") { (p: Go) -> Opened in
            guard let s = tools[p.tabId] else { return Opened() }
            return follow(s, await s.folder.go(p.typed))
        }
        Bridge.query("files.refresh") { (p: Tab) -> Bool in
            Haptics.tap()
            await tools[p.tabId]?.folder.load()
            return true
        }
        Bridge.action("files.mkdir") { (p: Name) in await tools[p.tabId]?.folder.commit(.newFolder, name: p.name) }
        Bridge.action("files.rename") { (p: Name) in
            guard let s = tools[p.tabId], let path = p.path, let e = entry(s, path) else { return }
            await s.folder.commit(.rename(e), name: p.name)
        }
        Bridge.action("files.delete") { (p: Path) in
            guard let s = tools[p.tabId], let e = entry(s, p.path) else { return }
            await s.folder.delete(e)
        }
        Bridge.action("files.upload") { (p: Upload) in
            guard let s = tools[p.tabId] else { return }
            if let error = p.error { s.folder.actions.message = error }
            s.folder.actions.upload(p.paths.map { URL(fileURLWithPath: $0) }, into: s.folder.dir, taken: s.folder.taken, ctx: s.ctx, cleanup: true)
        }
    }

    private static func registerFile() {
        struct Open: Decodable { var key: String; var tabId: String; var path: String; var fallbacks: [String]? }
        struct Save: Decodable { var key: String; var text: String; var force: Bool }
        struct Export: Decodable { var key: String; var text: String?; var share: Bool }
        struct Conflict: Decodable { var key: String; var choice: String; var text: String? }
        struct Range: Decodable { var key: String; var offset: Int64; var length: Int64 }
        struct Source: Decodable { var key: String; var text: String? }
        struct Picture: Decodable { var key: String; var src: String }

        Bridge.topic("files.file") { (p: Key) in files[p.key].map { fileState($0) } }
        Bridge.action("files.file.open") { (p: Open) in
            files.open(p.key) {
                ToolSessions.context(tabId: p.tabId).map { FileScreen(ctx: $0, path: p.path, fallbacks: p.fallbacks ?? []) }
            }
        }
        Bridge.action("files.file.close") { (p: Key) in files.close(p.key) { $0.model.stopDownload() } }
        Bridge.action("files.file.reload") { (p: Key) in await files[p.key]?.model.load() }
        Bridge.action("files.file.download") { (p: Key) in files[p.key]?.model.startDownload() }
        Bridge.action("files.file.cancelDownload") { (p: Key) in files[p.key]?.model.cancelDownload() }
        Bridge.action("files.file.showAsText") { (p: Key) in await files[p.key]?.model.showAsText() }
        Bridge.action("files.file.revert") { (p: Key) in files[p.key]?.model.revert() }
        Bridge.action("files.file.playbackFailed") { (p: Key) in files[p.key]?.model.streamFailed() }
        Bridge.query("files.file.save") { (p: Save) -> Bool in
            guard let s = files[p.key] else { return false }
            return await s.model.save(p.text, force: p.force)
        }
        Bridge.action("files.file.conflict") { (p: Conflict) in
            guard let s = files[p.key] else { return }
            s.model.conflict = false
            if p.choice == "reload" { await s.model.load() }
        }
        Bridge.action("files.file.export") { (p: Export) in
            guard let s = files[p.key], let url = s.model.textFile(p.text ?? s.model.content) else { return }
            if p.share { s.model.actions.shareURL = IdentifiedURL(url: url) }
            else { s.model.actions.exportURL = IdentifiedURL(url: url) }
        }
        Bridge.query("files.file.text") { (p: Key) -> String in files[p.key]?.model.content ?? "" }
        Bridge.query("files.file.range") { (p: Range) -> Data in
            guard let pieces = files[p.key]?.pieces(), p.offset >= 0, p.offset < pieces.file.size else { return Data() }
            let index = p.offset / StreamPieces.pieceSize
            let piece = try await pieces.piece(index)
            let from = Int(p.offset - index * StreamPieces.pieceSize)
            guard from < piece.count else { throw FileTransferError.changed }
            // The next piece is read ahead while this one plays.
            let next = (index + 1) * StreamPieces.pieceSize
            if next < pieces.file.size { Task { _ = try? await pieces.piece(index + 1) } }
            let to = Int(min(Int64(piece.count), Int64(from) + p.length))
            return piece.subdata(in: from..<to)
        }
        // The token each preview's helper signs with: what a page posts without it is not heard.
        var htmlTokens: [String: String] = [:]
        struct Preview: Decodable { var key: String; var web: Bool }
        struct Page: Encodable { var html: String; var web: Bool; var always: Bool }
        Bridge.query("files.file.html") { (p: Preview) -> Page in
            guard let m = files[p.key]?.model else { return Page(html: "", web: false, always: false) }
            let always = HTMLPage.allowsWeb(m.ctx.spaceId)
            let web = p.web || always
            let token = UUID().uuidString
            htmlTokens[p.key] = token
            let html = await HTMLPage.build(m.content, ctx: m.ctx, path: m.shownPath, web: web, token: token)
            return Page(html: html, web: web, always: always)
        }
        struct Printed: Decodable { var key: String; var text: String?; var web: Bool }
        struct Paper: Encodable { var name: String; var html: String }
        Bridge.query("files.file.printable") { (p: Printed) -> Paper in
            guard let m = files[p.key]?.model else { return Paper(name: "", html: "") }
            let web = !m.isMarkdown && (p.web || HTMLPage.allowsWeb(m.ctx.spaceId))
            let html = await HTMLPage.printable(p.text ?? m.content, markdown: m.isMarkdown, ctx: m.ctx, path: m.shownPath, web: web)
            return Paper(name: m.name, html: html)
        }
        struct Said: Decodable { var key: String; var message: String }
        struct Heard: Encodable { var blocked = false; var file: String?; var mail: String? }
        Bridge.query("files.file.htmlSaid") { (p: Said) -> Heard in
            guard let m = files[p.key]?.model,
                  let body = (try? JSONSerialization.jsonObject(with: Data(p.message.utf8))) as? [String: Any],
                  let said = HTMLAssets.message(body, token: htmlTokens[p.key] ?? "") else { return Heard() }
            switch said {
            case .blocked:
                return Heard(blocked: true)
            case .link(let href):
                switch await HTMLPage.target(href, ctx: m.ctx, path: m.shownPath) {
                case .web(let url) where url.scheme?.lowercased() == "mailto": return Heard(mail: url.absoluteString)
                case .web(let url): AppHost.model!.newTab(url: url, in: m.ctx.spaceId)
                case .file(let path): return Heard(file: path)
                case nil: break
                }
                return Heard()
            }
        }
        Bridge.action("files.file.htmlStop") { (p: Key) in
            guard let m = files[p.key]?.model else { return }
            HTMLPage.setAllowsWeb(false, spaceId: m.ctx.spaceId)
            DefaultsStore.save()
        }
        Bridge.action("files.file.htmlAlways") { (p: Key) in
            guard let m = files[p.key]?.model else { return }
            HTMLPage.setAllowsWeb(true, spaceId: m.ctx.spaceId)
            DefaultsStore.save()
        }
        Bridge.query("files.file.markdown") { (p: Source) -> [MarkdownBlockState] in
            guard let m = files[p.key]?.model else { return [] }
            return MarkdownDocument.document(Markdown.blocks(p.text ?? m.content)).map(MarkdownBlockState.init)
        }
        /// A picture of a Markdown file that is on the computer.
        Bridge.query("files.file.picture") { (p: Picture) -> Data in
            guard let m = files[p.key]?.model else { return Data() }
            return try await MarkdownDocument.picture(p.src, baseDir: (m.shownPath as NSString).deletingLastPathComponent, ctx: m.ctx)
        }
    }

    private static func registerCode() {
        struct Lines: Decodable { var key: String; var from: Int; var to: Int }
        struct Edit: Decodable { var key: String; var start: Int; var before: Int; var text: String; var length: Int }
        struct Reset: Decodable { var key: String; var text: String }
        struct Tokens: Encodable {
            /// Not lexed yet: ask again.
            var ready = false
            var stale = false
            /// The character range the answer covers.
            var start = 0
            var end = 0
            /// Triples of UTF-16 start, length and token kind.
            var tokens: [Int] = []
        }

        Bridge.query("files.code.tokens") { (p: Lines) -> Tokens in
            guard let s = files[p.key] else { return Tokens(ready: true) }
            let d = s.document()
            if d.stale { return Tokens(ready: true, stale: true) }
            guard d.ready else { return Tokens() }
            let lines = max(0, min(p.from, d.syntax.lineCount - 1))..<max(0, min(p.to, d.syntax.lineCount))
            guard !lines.isEmpty, !d.syntax.highlighter.isPlain else { return Tokens(ready: true) }
            let range = d.syntax.characterRange(ofLines: lines, length: d.text.length)
            let tokens = d.syntax.tokens(lines: lines, in: d.text).flatMap { [$0.location, $0.length, Int($0.kind.rawValue)] }
            return Tokens(ready: true, start: range.location, end: range.location + range.length, tokens: tokens)
        }
        Bridge.action("files.code.edit") { (p: Edit) in
            files[p.key]?.code?.edit(start: p.start, before: p.before, new: p.text, length: p.length)
        }
        /// The whole text again, when an edit didn't fit.
        Bridge.action("files.code.reset") { (p: Reset) in
            guard let s = files[p.key] else { return }
            s.code = CodeDocument(p.text, language: s.model.language, contentID: s.model.contentID)
        }
        Bridge.query("files.code.indent") { (p: Source) -> String in
            CodeStyle.indent(for: String((p.text ?? "").prefix(20_000)))
        }
        /// The syntax colors, by token kind: light and dark, or nil for the faint text color.
        Bridge.query("files.code.colors") { () -> [[UInt32]] in
            SyntaxKind.allCases.sorted { $0.rawValue < $1.rawValue }.map { kind in
                CodeStyle.color(kind).map { [$0.light, $0.dark] } ?? []
            }
        }
    }

    private struct Source: Decodable { var key: String?; var text: String? }

    private static func registerActions() {
        struct Perform: Decodable { var owner: String; var action: String; var path: String; var local: String? }
        struct Owner: Decodable { var owner: String; var what: String? }
        struct Option: Decodable { var name: String; var on: Bool }

        Bridge.action("files.perform") { (p: Perform) in
            guard let (a, ctx) = actions(p.owner) else { return }
            let action: FileActions.Action = switch p.action {
            case "save": .saveToFiles
            case "photos": .saveToPhotos
            default: .share
            }
            a.perform(action, path: p.path, ctx: ctx, local: p.local.map { URL(fileURLWithPath: $0) })
        }
        Bridge.action("files.stopTransfer") { (p: Owner) in actions(p.owner)?.actions.cancel() }
        Bridge.action("files.dismissMessage") { (p: Owner) in
            actions(p.owner)?.actions.message = nil
            if p.owner.hasPrefix("file:") { files[String(p.owner.dropFirst(5))]?.model.message = nil }
        }
        Bridge.action("files.handled") { (p: Owner) in
            guard let (a, _) = actions(p.owner) else { return }
            if p.what == "export" { a.exportURL = nil } else { a.shareURL = nil }
        }
        Bridge.action("files.option") { (p: Option) in
            if p.name == "wraps" { EditorOptions.shared.wraps = p.on } else { EditorOptions.shared.lineNumbers = p.on }
        }
    }
}
