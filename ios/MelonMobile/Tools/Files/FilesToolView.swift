import PhotosUI
import SwiftUI
import MelonKit

/// A file pushed over the folder it is listed in.
struct FsFile: Hashable {
    var path: String
    /// The line to show, from a search inside files.
    var line: Int?
}

/// The Space's files, one folder at a time (fs.tree loads lazily per folder). The up arrow goes to the folder above,
/// past the Space's own too, like Files on a computer.
struct FilesToolView: View {
    let ctx: ToolContext
    /// "" = the Space's folder; relative below it, absolute outside it.
    @State private var dir = ""
    @State private var goingUp = false
    @State private var opened: FsFile?
    @State private var started = false

    var body: some View {
        ZStack {
            FolderView(ctx: ctx, dir: dir, show: show, open: { opened = $0 })
                .id(dir)
                .transition(.asymmetric(insertion: .move(edge: goingUp ? .leading : .trailing),
                                        removal: .move(edge: goingUp ? .trailing : .leading)).combined(with: .opacity))
        }
        .navigationDestination(for: FsFile.self) { file in FileEditorView(ctx: ctx, path: file.path, line: file.line).spacesButtonBesideBack() }
        .navigationDestination(item: $opened) { file in FileEditorView(ctx: ctx, path: file.path, line: file.line).spacesButtonBesideBack() }
        .onAppear {
            guard !started else { return }
            started = true
            // The folder the desktop Files tab shows.
            if let d = ctx.tab.toolParam("dir") { dir = FsPaths.folder(d) }
        }
    }

    private func show(_ folder: String, _ up: Bool) {
        guard folder != dir else { return }
        goingUp = up // set on its own, so the folder leaving already knows which way it slides
        Task { @MainActor in withAnimation(.snappy(duration: 0.28)) { dir = folder } }
    }
}

private struct FolderView: View {
    let ctx: ToolContext
    let dir: String
    /// Show another folder (`up`: it slides in as the one above).
    let show: (String, Bool) -> Void
    let open: (FsFile) -> Void
    @State private var model: FolderModel
    @State private var contents: ContentSearchModel
    @State private var scope = SearchScope.names
    @State private var typingPath = false
    @State private var path = ""
    @State private var importing = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var choosingPhotos = false
    @State private var naming: FolderModel.Naming?
    @State private var name = ""
    @State private var deleting: FsEntry?

    init(ctx: ToolContext, dir: String, show: @escaping (String, Bool) -> Void, open: @escaping (FsFile) -> Void) {
        self.ctx = ctx
        self.dir = dir
        self.show = show
        self.open = open
        _model = State(initialValue: FolderModel(ctx: ctx, dir: dir))
        _contents = State(initialValue: ContentSearchModel(ctx: ctx, dir: dir))
    }

    private enum SearchScope { case names, contents }
    private var inFiles: Bool { scope == .contents && model.searching }
    private var findingNames: Bool { scope == .names && model.searching }

    private var actions: FileActions { model.actions }
    /// The root folder is named after the tab, which the computer can rename while `model` keeps the tab it started with.
    private var title: String { dir.isEmpty ? ctx.tab.shownTitle : model.title }

    var body: some View {
        List {
            if !model.searching, model.keepsListing, let error = model.error {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.secondary)
                    Button(L("Try Again"), systemImage: "arrow.clockwise") { Task { await model.load() } }
                }
            }
            if inFiles { ContentSearchSections(model: contents) }
            if findingNames, let found = model.found, !found.hits.isEmpty {
                Section {
                    ForEach(found.hits, id: \.path) { hit in result(hit) }
                } header: {
                    Text(model.summary(found))
                }
            }
            ForEach(model.searching ? [] : model.listed) { e in
                row(e) {
                    HStack(spacing: 12) {
                        if model.removing.contains(e.path) {
                            ProgressView().frame(width: 22)
                        } else {
                            Image(systemName: FileTypes.symbol(forPath: e.name, isDirectory: e.isDirectory))
                                .foregroundStyle(e.isDirectory ? Color.accentColor : .secondary)
                                .frame(width: 22)
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(e.name).lineLimit(1)
                            if model.removing.contains(e.path) {
                                Text(L(L("Deleting…"))).font(.caption).foregroundStyle(.secondary)
                            } else if !e.isDirectory, let size = e.size {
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
                    Button(L("Delete"), systemImage: "trash", role: .destructive) { deleting = e }
                }
                .disabled(model.removing.contains(e.path))
            }
        }
        .overlay {
            if inFiles { EmptyView() }
            else if model.searching { searchOverlay }
            else if model.entries == nil, model.error == nil { ProgressView() }
            else if !model.keepsListing, let error = model.error { StateView(symbol: "folder.badge.questionmark", title: L("Can't Open Folder"), message: error, actionTitle: L("Try Again")) { Task { await model.load() } } }
            else if model.listed.isEmpty, model.error == nil { ContentUnavailableView(L("Empty Folder"), systemImage: "folder") }
        }
        .searchable(text: $model.query, prompt: L("Search {title}", ["title": title]))
        .searchScopes($scope) {
            Text(L("Names")).tag(SearchScope.names)
            Text(L("In Files")).tag(SearchScope.contents)
        }
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .task(id: "\(scope == .names) \(model.searchRun) \(model.query)") { if scope == .names { await model.search() } }
        .task(id: ContentSearchModel.Request(query: scope == .contents ? model.query : "", options: contents.options)) {
            if scope == .contents { await contents.search(model.query) }
        }
        .onDisappear { model.stopSearch() }
        .refreshable { Haptics.tap(); await model.load() }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarTitleMenu {
            Button(L("Go to Folder…"), systemImage: "arrow.turn.down.right") { path = ""; typingPath = true }
            Button(L("Copy Path"), systemImage: "doc.on.doc") { UIPasteboard.general.string = dir.isEmpty ? "." : dir }
        }
        .alert(L("Go to Folder"), isPresented: $typingPath) {
            TextField(L("../docs, src/lib or /full/path"), text: $path)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button(L("Cancel"), role: .cancel) {}
            Button(L("Go")) { Task { follow(await model.go(path)) } }
        } message: {
            Text(L("A full path, or one from this folder."))
        }
        .toolbar {
            // Beside the Spaces button, where a back arrow would be.
            ToolbarItem(placement: .topBarLeading) {
                Button { Task { follow(await model.up()) } } label: { Image(systemName: "arrow.up") }
                    .disabled(!FsPaths.hasParent(dir) || model.climbing)
                    .accessibilityLabel(L("Up one folder"))
            }
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button(L("Upload from Files"), systemImage: "folder") { importing = true }
                    Button(L("Upload Photos or Videos"), systemImage: "photo.on.rectangle") { choosingPhotos = true }
                    Divider()
                    Button(L("New Folder"), systemImage: "folder.badge.plus") { name = ""; naming = .newFolder }
                } label: {
                    Image(systemName: "plus")
                }
                .disabled(actions.transfer != nil || model.entries == nil)
                .accessibilityLabel(L("Add"))
            }
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { actions.upload(urls, into: dir, taken: model.taken, ctx: ctx, scoped: true) }
            else if case .failure(let e) = result { actions.message = e.localizedDescription }
        }
        .photosPicker(isPresented: $choosingPhotos, selection: $photoItems, matching: .any(of: [.images, .videos]),
                      preferredItemEncoding: .current)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            Task { await uploadPhotos(items) }
        }
        .alert(naming?.title ?? L("New Folder"), isPresented: Binding(get: { naming != nil }, set: { if !$0 { naming = nil } })) {
            TextField(L("Name"), text: $name)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button(L("Cancel"), role: .cancel) { naming = nil }
            Button(naming?.action ?? L("Create")) { let n = naming; naming = nil; if let n { Task { await model.commit(n, name: name) } } }
                .disabled(!FolderModel.validName(name))
        }
        .confirmationDialog(deleting.map { L("Delete “{value}”?", ["value": $0.name]) } ?? "", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { e in
            Button(L("Delete"), role: .destructive) { Task { await model.delete(e) } }
            Button(L("Cancel"), role: .cancel) {}
        } message: { e in
            Text(FolderModel.deleteWarning(e, computer: ctx.computer))
        }
        .fileActions(actions)
        .onChange(of: actions.changed) { Task { await model.load() } }
        .task { await model.load() }
        .task { await model.listen() }
    }

    private func follow(_ to: FolderModel.Destination?) {
        guard let to else { return }
        show(to.folder, to.up)
        if let file = to.file { open(FsFile(path: file)) }
    }

    /// A folder changes what is shown; a file is pushed over it.
    @ViewBuilder private func row<Label: View>(_ e: FsEntry, @ViewBuilder label: () -> Label) -> some View {
        if e.isDirectory {
            Button { model.query = ""; show(FsPaths.folder(e.path), false) } label: {
                HStack {
                    label()
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
                .contentShape(.rect)
            }
            .tint(.primary)
        } else {
            NavigationLink(value: FsFile(path: e.path), label: label)
        }
    }

    private func result(_ hit: FsSearchState.Hit) -> some View {
        let (e, inside) = model.result(hit)
        return row(e) {
            HStack(spacing: 12) {
                Image(systemName: FileTypes.symbol(forPath: e.name, isDirectory: e.isDirectory))
                    .foregroundStyle(e.isDirectory ? Color.accentColor : .secondary)
                    .frame(width: 22)
                VStack(alignment: .leading, spacing: 1) {
                    Text(e.name).lineLimit(1)
                    if !inside.isEmpty {
                        Text(inside).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                    }
                }
                Spacer(minLength: 0)
            }
        }
        .contextMenu { menu(for: e) }
    }

    @ViewBuilder private var searchOverlay: some View {
        if let f = model.found, f.done, f.hits.isEmpty {
            if let e = f.error { ContentUnavailableView(L("Couldn't Search"), systemImage: "exclamationmark.triangle", description: Text(e)) }
            else { ContentUnavailableView.search(text: model.query) }
        } else if model.found?.hits.isEmpty != false {
            ProgressView(FolderModel.searchProgress(model.found))
        }
    }

    @ViewBuilder private func menu(for e: FsEntry) -> some View {
        if !e.isDirectory {
            Button(L("Save to Files"), systemImage: "square.and.arrow.down") { actions.perform(.saveToFiles, path: e.path, ctx: ctx) }
            if FileTypes.kind(forPath: e.name)?.savesToPhotos == true {
                Button(L("Save to Photos"), systemImage: "photo.badge.plus") { actions.perform(.saveToPhotos, path: e.path, ctx: ctx) }
            }
            Button(L(L("Share…")), systemImage: "square.and.arrow.up") { actions.perform(.share, path: e.path, ctx: ctx) }
            Divider()
        }
        Button(L("Copy Path"), systemImage: "doc.on.doc") { UIPasteboard.general.string = e.path }
        Button(L(L("Rename…")), systemImage: "pencil") { name = e.name; naming = .rename(e) }
        Divider()
        Button(L("Delete"), systemImage: "trash", role: .destructive) { deleting = e }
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
        actions.upload(files, into: dir, taken: model.taken, ctx: ctx, cleanup: true)
    }
}
