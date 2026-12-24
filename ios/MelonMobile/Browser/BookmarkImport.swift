import MelonKit
import SwiftUI
import UniformTypeIdentifiers

/// "Import" in Favorites: a bookmarks file another browser exported, picked in the Files browser and read by
/// `BookmarksFile`. Its web bookmarks become This Phone's favorites, under their folders' names.
private struct BookmarksImporter: ViewModifier {
    @Binding var isPresented: Bool
    @Environment(AppModel.self) private var model
    @State private var message: String?

    func body(content: Content) -> some View {
        content
            // Any file: Chrome's own "Bookmarks" file has no extension.
            .fileImporter(isPresented: $isPresented, allowedContentTypes: [.html, .json, .data]) { result in
                guard case .success(let url) = result else { return }
                Task { await read(url) }
            }
            .alert("Bookmarks", isPresented: Binding(get: { message != nil }, set: { if !$0 { message = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(message ?? "")
            }
    }

    private func read(_ url: URL) async {
        let result = await Task.detached(priority: .userInitiated) { () -> Result<BookmarksFile.Result, Error> in
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            return Result { try BookmarksFile.read(url) }
        }.value
        switch result {
        case .failure(let error):
            message = error.localizedDescription
        case .success(let file):
            let added = model.phone.addFavorites(file.bookmarks.map {
                Favorite(url: $0.url, title: $0.title, folder: $0.path.isEmpty ? nil : $0.path.joined(separator: " / "))
            })
            var text = added == 0 ? "They're all in your favorites already." : "Added \(added.formatted()) to your favorites."
            if file.truncated { text += " Only the first \(BookmarksFile.maxItems.formatted()) bookmarks were read." }
            if file.skipped > 0 { text += file.skipped == 1 ? " Left out 1 that isn't a web page." : " Left out \(file.skipped.formatted()) that aren't web pages." }
            message = text
        }
    }
}

extension View {
    func bookmarksImporter(isPresented: Binding<Bool>) -> some View { modifier(BookmarksImporter(isPresented: isPresented)) }
}
