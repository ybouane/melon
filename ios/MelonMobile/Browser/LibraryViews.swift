import SwiftUI
import QuickLook

/// Opens a URL from a library list: in the current page when there is one, else as a new tab.
@MainActor
private func openFromLibrary(_ url: URL, model: AppModel) {
    // Clear the sheet before closing the drawer, so the root doesn't pick the same sheet up again.
    model.sheet = nil
    model.isDrawerPresented = false
    let space = model.isPrivateSelected ? AppModel.privateSpaceId : (model.isPhoneSelected ? AppModel.phoneSpaceId : model.selectedSpaceId)
    model.newTab(url: url, in: space)
}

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
                            Button { if let u = URL(string: e.url) { openFromLibrary(u, model: model) } } label: {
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
                Button("Last hour", role: .destructive) { model.phone.clearHistory(since: .now.addingTimeInterval(-3600)) }
                Button("Today", role: .destructive) { model.phone.clearHistory(since: Calendar.current.startOfDay(for: .now)) }
                Button("All history", role: .destructive) { model.phone.clearHistory() }
            }
        }
    }

    private var grouped: [(String, [HistoryEntry])] {
        let q = query.lowercased()
        let list = q.isEmpty ? model.phone.history : model.phone.history.filter { $0.title.lowercased().contains(q) || $0.url.lowercased().contains(q) }
        let f = DateFormatter(); f.dateStyle = .medium; f.doesRelativeDateFormatting = true
        var out: [(String, [HistoryEntry])] = []
        for e in list.prefix(800) {
            let day = f.string(from: e.visitedAt)
            if out.last?.0 == day { out[out.count - 1].1.append(e) } else { out.append((day, [e])) }
        }
        return out
    }
}

// MARK: - Favorites

struct FavoritesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var renaming: Favorite?
    @State private var newName = ""

    var body: some View {
        NavigationStack {
            List {
                ForEach(model.phone.favorites) { f in
                    Button { if let u = URL(string: f.url) { openFromLibrary(u, model: model) } } label: {
                        LibraryRow(title: f.title.isEmpty ? f.url : f.title, subtitle: URLInput.display(URL(string: f.url)), url: URL(string: f.url))
                    }
                    .buttonStyle(.plain)
                    .contextMenu {
                        Button("Rename", systemImage: "pencil") { newName = f.title; renaming = f }
                        if let u = URL(string: f.url) { ShareLink(item: u) }
                    }
                }
                .onDelete { idx in model.phone.removeFavorites(Set(idx.map { model.phone.favorites[$0].id })) }
            }
            .overlay {
                if model.phone.favorites.isEmpty {
                    ContentUnavailableView("No Favorites", systemImage: "star", description: Text("Add a page from its ••• menu."))
                }
            }
            .navigationTitle("Favorites")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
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
                            let t = model.phone.restore(a)
                            model.sheet = nil
                            model.isDrawerPresented = false
                            model.open(.phone(t.id))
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
                        Text("This Phone tabs you haven't opened for 12 hours move here. Tap one to restore it.")
                    }
                }
            }
            .overlay {
                if model.phone.archive.isEmpty {
                    ContentUnavailableView("Archive Is Empty", systemImage: "archivebox",
                                           description: Text("This Phone tabs you haven't opened for 12 hours are archived here, so the tab list stays short."))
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
                                    ProgressView(value: item.fraction)
                                    Text(sizeText(item)).font(.caption).foregroundStyle(.secondary)
                                case .finished:
                                    Text(ByteCountFormatter.string(fromByteCount: item.received, countStyle: .file)).font(.caption).foregroundStyle(.secondary)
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

    private func sizeText(_ item: DownloadManager.Item) -> String {
        let r = ByteCountFormatter.string(fromByteCount: item.received, countStyle: .file)
        guard item.expected > 0 else { return r }
        return "\(r) of \(ByteCountFormatter.string(fromByteCount: item.expected, countStyle: .file))"
    }
}

struct IdentifiedURL: Identifiable { var url: URL; var id: String { url.absoluteString } }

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
