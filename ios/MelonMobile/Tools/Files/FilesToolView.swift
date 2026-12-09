import PhotosUI
import SwiftUI
import MelonKit

enum FsNav: Hashable { case dir(String), file(String) }

/// The Space's files, one folder per screen (fs.tree loads lazily per folder).
struct FilesToolView: View {
    let ctx: ToolContext
    /// The folder the desktop Files tab shows, opened over the Space's root (Back goes to the root).
    @State private var start: FsNav?
    @State private var started = false

    var body: some View {
        FolderView(ctx: ctx, dir: "")
            .navigationDestination(for: FsNav.self) { nav in
                switch nav {
                case .dir(let path): FolderView(ctx: ctx, dir: path).spacesButtonBesideBack()
                case .file(let path): FileEditorView(ctx: ctx, path: path).spacesButtonBesideBack()
                }
            }
            .navigationDestination(item: $start) { nav in
                if case .dir(let path) = nav { FolderView(ctx: ctx, dir: path).spacesButtonBesideBack() }
            }
            .onAppear {
                guard !started else { return }
                started = true
                if let d = ctx.tab.toolParam("dir"), d != "." { start = .dir(d) }
            }
    }
}

private struct FolderView: View {
    let ctx: ToolContext
    let dir: String
    @State private var entries: [FsEntry]?
    @State private var error: String?
    @State private var query = ""
    @State private var actions = FileActions()
    @State private var importing = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var choosingPhotos = false
    @State private var naming: Naming?
    @State private var name = ""
    @State private var deleting: FsEntry?

    /// The name being typed: a new folder, or an item being renamed.
    enum Naming: Identifiable {
        case newFolder
        case rename(FsEntry)
        var id: String { if case .rename(let e) = self { "rename-\(e.path)" } else { "new-folder" } }
    }

    var body: some View {
        List {
            ForEach(filtered) { e in
                NavigationLink(value: e.isDirectory ? FsNav.dir(e.path) : FsNav.file(e.path)) {
                    HStack(spacing: 12) {
                        Image(systemName: FileTypes.symbol(forPath: e.name, isDirectory: e.isDirectory))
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
                .contextMenu { menu(for: e) }
                .swipeActions {
                    Button("Delete", systemImage: "trash", role: .destructive) { deleting = e }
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
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button("Upload from Files", systemImage: "folder") { importing = true }
                    Button("Upload Photos or Videos", systemImage: "photo.on.rectangle") { choosingPhotos = true }
                    Divider()
                    Button("New Folder", systemImage: "folder.badge.plus") { name = ""; naming = .newFolder }
                } label: {
                    Image(systemName: "plus")
                }
                .disabled(actions.transfer != nil || entries == nil)
                .accessibilityLabel("Add")
            }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { actions.upload(urls, into: dir, taken: taken, ctx: ctx, scoped: true) }
            else if case .failure(let e) = result { actions.message = e.localizedDescription }
        }
        .photosPicker(isPresented: $choosingPhotos, selection: $photoItems, matching: .any(of: [.images, .videos]),
                      preferredItemEncoding: .current)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            Task { await uploadPhotos(items) }
        }
        .alert(namingTitle, isPresented: Binding(get: { naming != nil }, set: { if !$0 { naming = nil } })) {
            TextField("Name", text: $name)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Cancel", role: .cancel) { naming = nil }
            Button(namingAction) { let n = naming; naming = nil; if let n { Task { await commit(n) } } }
                .disabled(!validName)
        }
        .confirmationDialog(deleting.map { "Delete “\($0.name)”?" } ?? "", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { e in
            Button("Delete", role: .destructive) { Task { await delete(e) } }
            Button("Cancel", role: .cancel) {}
        } message: { e in
            Text(e.isDirectory ? "The folder and everything in it are deleted on \(ctx.computer)." : "The file is deleted on \(ctx.computer).")
        }
        .fileActions(actions)
        .onChange(of: actions.changed) { Task { await load() } }
        .task { await load() }
        .task { await listen() }
    }

    @ViewBuilder private func menu(for e: FsEntry) -> some View {
        if !e.isDirectory {
            Button("Save to Files", systemImage: "square.and.arrow.down") { actions.perform(.saveToFiles, path: e.path, ctx: ctx) }
            if FileTypes.kind(forPath: e.name)?.savesToPhotos == true {
                Button("Save to Photos", systemImage: "photo.badge.plus") { actions.perform(.saveToPhotos, path: e.path, ctx: ctx) }
            }
            Button("Share…", systemImage: "square.and.arrow.up") { actions.perform(.share, path: e.path, ctx: ctx) }
            Divider()
        }
        Button("Copy Path", systemImage: "doc.on.doc") { UIPasteboard.general.string = e.path }
        Button("Rename…", systemImage: "pencil") { name = e.name; naming = .rename(e) }
        Divider()
        Button("Delete", systemImage: "trash", role: .destructive) { deleting = e }
    }

    private var namingTitle: String {
        if case .rename(let e) = naming { return "Rename “\(e.name)”" }
        return "New Folder"
    }

    private var namingAction: String { if case .rename = naming { "Rename" } else { "Create" } }

    private var validName: Bool {
        let n = name.trimmingCharacters(in: .whitespaces)
        return !n.isEmpty && n != "." && n != ".." && !n.contains("/")
    }

    /// Names in this folder, for uploads to pick a free one.
    private var taken: Set<String> { Set((entries ?? []).map(\.name)) }

    private func child(_ n: String) -> String { dir.isEmpty || dir == "." ? n : "\(dir)/\(n)" }

    private func commit(_ n: Naming) async {
        let newName = name.trimmingCharacters(in: .whitespaces)
        do {
            switch n {
            case .newFolder:
                _ = try await ctx.session.call("fs.mkdir", ["spaceId": .string(ctx.spaceId), "path": .string(child(newName))])
            case .rename(let e):
                guard newName != e.name else { return }
                let to = ((e.path as NSString).deletingLastPathComponent as NSString).appendingPathComponent(newName)
                _ = try await ctx.session.call("fs.rename", ["spaceId": .string(ctx.spaceId), "from": .string(e.path), "to": .string(to)])
            }
            Haptics.success()
            await load()
        } catch {
            actions.message = error.localizedDescription
        }
    }

    private func delete(_ e: FsEntry) async {
        do {
            _ = try await ctx.session.call("fs.delete", ["spaceId": .string(ctx.spaceId), "path": .string(e.path)])
            entries?.removeAll { $0.path == e.path }
            await load()
        } catch {
            actions.message = error.localizedDescription
        }
    }

    /// Photos and videos copied out of the library (original names), then uploaded together.
    private func uploadPhotos(_ items: [PhotosPickerItem]) async {
        var files: [URL] = []
        for item in items {
            do {
                if let m = try await item.loadTransferable(type: PickedMedia.self) { files.append(m.url) }
            } catch {
                actions.message = error.localizedDescription
            }
        }
        actions.upload(files, into: dir, taken: taken, ctx: ctx, cleanup: true)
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
