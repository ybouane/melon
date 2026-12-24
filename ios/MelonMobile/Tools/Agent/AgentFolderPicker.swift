import SwiftUI
import MelonKit

/// The folder a new session runs in: browse the Space's computer one folder at a time, then use the one you're in.
/// `folder` is "" for the Space's own folder, else the path as the Core names it (relative below it, absolute outside).
struct AgentFolderPicker: View {
    let ctx: ToolContext
    @Binding var folder: String
    @Environment(\.dismiss) private var dismiss
    @State private var dir: String
    @State private var dirs: [FsEntry] = []
    @State private var error: String?
    @State private var loading = true

    init(ctx: ToolContext, folder: Binding<String>) {
        self.ctx = ctx
        _folder = folder
        _dir = State(initialValue: folder.wrappedValue)
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button { goUp() } label: { Label("Up", systemImage: "arrow.up.left") }
                        .disabled(!FsPaths.hasParent(dir))
                }
                Section {
                    ForEach(dirs) { e in
                        Button { dir = FsPaths.folder(e.path) } label: { Label(e.name, systemImage: "folder") }
                    }
                    if loading { ProgressView() }
                    else if let error { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red) }
                    else if dirs.isEmpty { Text("No folders in here").foregroundStyle(.secondary) }
                } header: { Text(dir.isEmpty ? "This Space's folder" : dir).textCase(nil) }
            }
            .navigationTitle("Folder")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Use This Folder") { folder = dir; dismiss() }
                }
            }
            .task(id: dir) { await load() }
        }
    }

    private func load() async {
        loading = true
        error = nil
        do {
            dirs = try await AgentFolders.list(ctx, dir)
        } catch {
            dirs = []
            self.error = error.localizedDescription
        }
        loading = false
    }

    private func goUp() {
        Task {
            if let above = await AgentFolders.up(ctx, dir) { dir = above }
        }
    }
}
