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
