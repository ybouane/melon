import SwiftUI
import MelonKit

enum FsNav: Hashable { case dir(String), file(String) }

/// The Space's files, one folder per screen (fs.tree loads lazily per folder).
struct FilesToolView: View {
    let ctx: ToolContext

    var body: some View {
        FolderView(ctx: ctx, dir: "")
            .navigationDestination(for: FsNav.self) { nav in
                switch nav {
                case .dir(let path): FolderView(ctx: ctx, dir: path)
                case .file(let path): FileEditorView(ctx: ctx, path: path)
                }
            }
    }
}

private struct FolderView: View {
    let ctx: ToolContext
    let dir: String
    @State private var entries: [FsEntry]?
    @State private var error: String?
    @State private var query = ""

    var body: some View {
        List {
            ForEach(filtered) { e in
                NavigationLink(value: e.isDirectory ? FsNav.dir(e.path) : FsNav.file(e.path)) {
                    HStack(spacing: 12) {
                        Image(systemName: FileKind.symbol(for: e))
                            .foregroundStyle(e.isDirectory ? Color.accentColor : .secondary)
                            .frame(width: 22)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(e.name).lineLimit(1)
                            if !e.isDirectory, let size = e.size {
                                Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 0)
                        if let g = e.git, g != "clean" {
                            Circle().fill(g == "untracked" || g == "added" ? .green : (g == "deleted" ? .red : .orange)).frame(width: 7, height: 7)
                                .accessibilityLabel(g)
                        }
                    }
                }
                .contextMenu {
                    Button("Copy Path", systemImage: "doc.on.doc") { UIPasteboard.general.string = e.path }
                }
            }
        }
        .overlay {
            if entries == nil, error == nil { ProgressView() }
            else if let error { StateView(symbol: "folder.badge.questionmark", title: "Can't Open Folder", message: error, actionTitle: "Try Again") { Task { await load() } } }
            else if filtered.isEmpty { ContentUnavailableView(query.isEmpty ? "Empty Folder" : "No Matches", systemImage: "folder") }
        }
        .searchable(text: $query, prompt: "Filter")
        .refreshable { await load() }
        .navigationTitle(dir.isEmpty ? ctx.tab.shownTitle : (dir as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .task { await listen() }
    }

    private var filtered: [FsEntry] {
        let list = (entries ?? []).sorted { a, b in
            a.isDirectory != b.isDirectory ? a.isDirectory : a.name.localizedStandardCompare(b.name) == .orderedAscending
        }
        return query.isEmpty ? list : list.filter { $0.name.localizedCaseInsensitiveContains(query) }
    }

    private func load() async {
        do { entries = try await ctx.session.fsTree(spaceId: ctx.spaceId, dir: dir); error = nil }
        catch { self.error = error.localizedDescription }
    }

    /// Refetch when something inside this folder is added, removed or changed.
    private func listen() async {
        for await e in ctx.session.events() {
            if e.name == "melon.resync" { await load(); continue }
            guard e.name == "fs.changed", e.payload["spaceId"]?.string == ctx.spaceId,
                  let path = e.payload["event"]?["path"]?.string else { continue }
            let parent = (path as NSString).deletingLastPathComponent
            if parent == dir || (dir.isEmpty && parent == ".") { await load() }
        }
    }
}

enum FileKind {
    static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "heic", "webp", "bmp", "tiff", "ico"]

    static func isImage(_ path: String) -> Bool { imageExtensions.contains((path as NSString).pathExtension.lowercased()) }

    static func symbol(for e: FsEntry) -> String {
        if e.isDirectory { return "folder.fill" }
        let ext = (e.name as NSString).pathExtension.lowercased()
        switch ext {
        case _ where imageExtensions.contains(ext): return "photo"
        case "swift", "ts", "tsx", "js", "jsx", "py", "rs", "go", "c", "cc", "cpp", "h", "m", "mm", "java", "kt", "rb", "sh": return "chevron.left.forwardslash.chevron.right"
        case "md", "txt", "rtf": return "doc.text"
        case "json", "yml", "yaml", "toml", "plist", "xml": return "curlybraces"
        case "pdf": return "doc.richtext"
        case "zip", "gz", "tar": return "doc.zipper"
        default: return "doc"
        }
    }
}

/// A file: an image preview, or text with lightweight editing. Saving checks the file's mtime first so a change made on
/// the computer since it was opened isn't silently overwritten.
struct FileEditorView: View {
    let ctx: ToolContext
    let path: String
    @State private var text = ""
    @State private var original = ""
    @State private var openedMtime: Double?
    @State private var image: UIImage?
    @State private var state: LoadState = .loading
    @State private var editing = false
    @State private var saving = false
    @State private var conflict = false
    @State private var saveError: String?
    @FocusState private var focused: Bool

    enum LoadState: Equatable { case loading, text, image, tooLarge(Double), failed(String) }
    static let maxTextBytes: Double = 2_000_000

    var body: some View {
        Group {
            switch state {
            case .loading: ProgressView()
            case .failed(let why): StateView(symbol: "doc.questionmark", title: "Can't Open File", message: why, actionTitle: "Try Again") { Task { await load() } }
            case .tooLarge(let size):
                StateView(symbol: "doc", title: "File Too Large",
                          message: "\(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)) is too big to open on the phone.")
            case .image:
                if let image {
                    ScrollView([.horizontal, .vertical]) {
                        Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: 900).padding()
                    }
                    .accessibilityLabel("Image preview")
                }
            case .text:
                TextEditor(text: $text)
                    .font(.system(.footnote, design: .monospaced))
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .scrollContentBackground(.hidden)
                    .focused($focused)
                    .disabled(!editing)
                    .padding(.horizontal, 6)
            }
        }
        .navigationTitle((path as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if state == .text {
                ToolbarItem(placement: .primaryAction) {
                    if saving { ProgressView() }
                    else if editing {
                        Button("Save") { Task { await save(force: false) } }.disabled(text == original)
                    } else {
                        Button("Edit") { editing = true; focused = true }
                    }
                }
            }
        }
        .confirmationDialog("This file changed on \(ctx.computer) since you opened it.", isPresented: $conflict, titleVisibility: .visible) {
            Button("Reload Their Version", role: .destructive) { Task { editing = false; await load() } }
            Button("Overwrite With Mine") { Task { await save(force: true) } }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Couldn't Save", isPresented: Binding(get: { saveError != nil }, set: { if !$0 { saveError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(saveError ?? "") }
        .task { await load() }
    }

    private func load() async {
        state = .loading
        do {
            let stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: path)
            if stat["exists"]?.bool == false { state = .failed("The file no longer exists."); return }
            openedMtime = stat["mtime"]?.number
            if FileKind.isImage(path) {
                let r = try await ctx.session.call("fs.readBase64", ["spaceId": .string(ctx.spaceId), "path": .string(path)])
                guard let b64 = r["dataBase64"]?.string, let data = Data(base64Encoded: b64), let img = UIImage(data: data) else {
                    state = .failed("This image can't be shown."); return
                }
                image = img
                state = .image
                return
            }
            if let size = stat["size"]?.number, size > Self.maxTextBytes { state = .tooLarge(size); return }
            let content = try await ctx.session.fsRead(spaceId: ctx.spaceId, path: path)
            text = content; original = content
            state = .text
        } catch {
            state = .failed(error.localizedDescription)
        }
    }

    private func save(force: Bool) async {
        saving = true
        defer { saving = false }
        do {
            if !force {
                let stat = try await ctx.session.fsStat(spaceId: ctx.spaceId, path: path)
                if let now = stat["mtime"]?.number, let opened = openedMtime, abs(now - opened) > 0.5 {
                    conflict = true
                    return
                }
            }
            try await ctx.session.fsWrite(spaceId: ctx.spaceId, path: path, content: text)
            original = text
            openedMtime = try? await ctx.session.fsStat(spaceId: ctx.spaceId, path: path)["mtime"]?.number
            editing = false
            focused = false
            Haptics.success()
        } catch {
            saveError = error.localizedDescription
        }
    }
}
