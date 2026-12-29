import SwiftUI
import UniformTypeIdentifiers
import MelonKit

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
            .alert(L("Bookmarks"), isPresented: Binding(get: { message != nil }, set: { if !$0 { message = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(message ?? "")
            }
    }

    private func read(_ url: URL) async {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        message = await model.phone.importBookmarks(from: url)
    }
}

extension View {
    func bookmarksImporter(isPresented: Binding<Bool>) -> some View { modifier(BookmarksImporter(isPresented: isPresented)) }
}
