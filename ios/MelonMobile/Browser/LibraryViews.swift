import SwiftUI
import QuickLook

// MARK: - History

struct HistoryView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var confirmClear = false

    var body: some View {
        NavigationStack {
            let groups = grouped
            List {
                ForEach(groups, id: \.0) { day, entries in
                    Section(day) {
                        ForEach(entries) { e in
                            Button { if let u = URL(string: e.url) { model.openFromLibrary(u) } } label: {
                                LibraryRow(title: e.title.isEmpty ? e.url : e.title, subtitle: URLInput.display(URL(string: e.url)), url: URL(string: e.url))
                            }
                            .buttonStyle(.plain)
                            .contextMenu {
                                if let u = URL(string: e.url) {
                                    ShareLink(item: u)
                                    Button("Copy Link", systemImage: "doc.on.doc") { UIPasteboard.general.url = u }
                                }
                            }
                        }
                        .onDelete { idx in model.phone.removeHistory(Set(idx.map { entries[$0].id })) }
                    }
                }
            }
            .overlay {
                if groups.isEmpty {
                    ContentUnavailableView(query.isEmpty ? "No History" : "No Results", systemImage: "clock",
                                           description: Text(query.isEmpty ? "Pages you visit appear here. Private tabs are never kept." : "Nothing matches “\(query)”."))
                }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always))
            .navigationTitle("History")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .bottomBar) {
                    Button("Clear…", role: .destructive) { confirmClear = true }.disabled(model.phone.history.isEmpty)
                }
            }
            .confirmationDialog("Clear history", isPresented: $confirmClear) {
                ForEach(HistoryList.ClearRange.allCases, id: \.self) { range in
                    Button(range.title, role: .destructive) { model.phone.clearHistory(since: range.since) }
                }
            }
        }
    }

    private var grouped: [(String, [HistoryEntry])] { HistoryList.days(model.phone.history, query: query) }
}

// MARK: - Favorites

struct FavoritesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var renaming: Favorite?
    @State private var newName = ""
    @State private var importing = false

    /// The favorites added here first, then each imported folder's, in the order they came.
    private var favoriteFolders: [(name: String, favorites: [Favorite])] {
        var order = [""]
        var by: [String: [Favorite]] = ["": []]
        for f in model.phone.favorites {
            let name = f.folder ?? ""
            if by[name] == nil { order.append(name) }
            by[name, default: []].append(f)
        }
        return order.compactMap { name in by[name].flatMap { $0.isEmpty ? nil : (name, $0) } }
    }

    var body: some View {
        NavigationStack {
            List {
                ForEach(favoriteFolders, id: \.name) { group in
                    Section {
                        ForEach(group.favorites) { f in
                            Button { if let u = URL(string: f.url) { model.openFromLibrary(u) } } label: {
                                LibraryRow(title: f.title.isEmpty ? f.url : f.title, subtitle: URLInput.display(URL(string: f.url)), url: URL(string: f.url))
                            }
                            .buttonStyle(.plain)
                            .contextMenu {
                                Button("Rename", systemImage: "pencil") { newName = f.title; renaming = f }
                                if let u = URL(string: f.url) { ShareLink(item: u) }
                            }
                        }
                        .onDelete { idx in model.phone.removeFavorites(Set(idx.map { group.favorites[$0].id })) }
                    } header: {
                        if !group.name.isEmpty { Text(group.name) }
                    }
                }
            }
            .overlay {
                if model.phone.favorites.isEmpty {
                    ContentUnavailableView("No Favorites", systemImage: "star", description: Text("Add a page from its ••• menu, or import a bookmarks file."))
                }
            }
            .navigationTitle("Favorites")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Import", systemImage: "square.and.arrow.down") { importing = true } }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .bookmarksImporter(isPresented: $importing)
            .alert("Rename Favorite", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
                TextField("Name", text: $newName)
                Button("Save") { if let r = renaming { model.phone.renameFavorite(id: r.id, title: newName) } }
                Button("Cancel", role: .cancel) {}
            }
        }
    }
}

// MARK: - Archive

struct ArchiveView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(model.phone.archive) { a in
                        Button {
                            model.restoreAndOpen(a)
                        } label: {
                            LibraryRow(title: a.title.isEmpty ? a.url : a.title, subtitle: "Archived \(RelativeTime.string(a.archivedAt))", url: URL(string: a.url))
                        }
                        .buttonStyle(.plain)
                        .swipeActions(edge: .leading) {
                            Button("Restore", systemImage: "arrow.uturn.backward") { _ = model.phone.restore(a) }.tint(.accentColor)
                        }
                    }
                    .onDelete { idx in model.phone.removeArchived(Set(idx.map { model.phone.archive[$0].id })) }
                } footer: {
                    if !model.phone.archive.isEmpty {
                        Text("\(ThisDevice.spaceName) tabs you haven't opened for 7 days move here. Tap one to restore it.")
                    }
                }
            }
            .overlay {
                if model.phone.archive.isEmpty {
                    ContentUnavailableView("Archive Is Empty", systemImage: "archivebox",
                                           description: Text("\(ThisDevice.spaceName) tabs you haven't opened for 7 days are archived here, so the tab list stays short."))
                }
            }
            .navigationTitle("Archive")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .bottomBar) {
                    Button("Clear Archive", role: .destructive) { model.phone.clearArchive() }.disabled(model.phone.archive.isEmpty)
                }
            }
        }
    }
}

// MARK: - Downloads

struct DownloadsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var preview: URL?
    @State private var sharing: URL?

    var body: some View {
        NavigationStack {
            List {
                ForEach(model.downloads.items) { item in
                    Button {
                        if item.state == .finished { preview = item.fileURL }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: symbol(item))
                                .font(.title3)
                                .foregroundStyle(item.state == .failed ? .red : .secondary)
                                .frame(width: 28)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(item.filename).lineLimit(1)
                                switch item.state {
                                case .running:
                                    if item.expected > 0 { ProgressView(value: item.fraction) } else { IndeterminateBar() }
                                    Text(item.progressText).font(.caption).foregroundStyle(.secondary)
                                case .finished:
                                    Text(DownloadManager.size(item.received)).font(.caption).foregroundStyle(.secondary)
                                case .failed:
                                    Text(item.error ?? "Failed").font(.caption).foregroundStyle(.red)
                                case .cancelled:
                                    Text("Cancelled").font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            Spacer(minLength: 0)
                            if item.state == .running {
                                Button { model.downloads.cancel(item) } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                                    .buttonStyle(.plain).accessibilityLabel("Cancel download")
                            }
                        }
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .swipeActions {
                        Button("Delete", systemImage: "trash", role: .destructive) { model.downloads.remove(item) }
                        if let u = item.fileURL, item.state == .finished {
                            Button("Share", systemImage: "square.and.arrow.up") { sharing = u }.tint(.blue)
                        }
                    }
                }
            }
            .overlay {
                if model.downloads.items.isEmpty {
                    ContentUnavailableView("No Downloads", systemImage: "arrow.down.circle",
                                           description: Text("Files you download are saved to Melon › Downloads in the Files app."))
                }
            }
            .navigationTitle("Downloads")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .bottomBar) {
                    Button("Clear") { model.downloads.clearFinished() }.disabled(model.downloads.items.allSatisfy { $0.state == .running })
                }
            }
            .quickLookPreview($preview)
            .sheet(item: Binding(get: { sharing.map(IdentifiedURL.init) }, set: { sharing = $0?.url })) { item in
                ActivityView(items: [item.url]).presentationDetents([.medium, .large])
            }
            .onAppear { model.downloads.markSeen() }
        }
    }

    private func symbol(_ item: DownloadManager.Item) -> String {
        switch item.state {
        case .running: "arrow.down.circle"
        case .finished: "doc"
        case .failed: "exclamationmark.triangle"
        case .cancelled: "xmark.circle"
        }
    }
}

private struct LibraryRow: View {
    var title: String
    var subtitle: String?
    var url: URL?

    var body: some View {
        HStack(spacing: 12) {
            Favicon(url: url, size: 20)
            VStack(alignment: .leading, spacing: 1) {
                Text(title).lineLimit(1)
                if let subtitle { Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            }
            Spacer(minLength: 0)
        }
        .contentShape(.rect)
    }
}
