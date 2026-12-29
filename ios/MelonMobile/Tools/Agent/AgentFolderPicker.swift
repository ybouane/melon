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
    /// The folder `dirs` lists.
    @State private var listed: String?

    init(ctx: ToolContext, folder: Binding<String>) {
        self.ctx = ctx
        _folder = folder
        _dir = State(initialValue: folder.wrappedValue)
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button { goUp() } label: { Label(L("Up"), systemImage: "arrow.up.left") }
                        .disabled(!FsPaths.hasParent(dir))
                }
                Section {
                    ForEach(dirs) { e in
                        Button { dir = FsPaths.folder(e.path) } label: { Label(e.name, systemImage: "folder") }
                    }
                    if loading { ProgressView() }
                    else if let error {
                        Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red)
                        Button(L("Try Again"), systemImage: "arrow.clockwise") { Task { await load() } }
                    }
                    else if dirs.isEmpty { Text(L("No folders in here")).foregroundStyle(.secondary) }
                } header: { Text(dir.isEmpty ? L("This Space's folder") : dir).textCase(nil) }
            }
            .navigationTitle(L("Folder"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L("Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L("Use This Folder")) { folder = dir; dismiss() }
                }
            }
            .task(id: dir) { await load() }
            .task {
                // A listing that failed, or went stale, while the connection was down is asked for again.
                for await e in ctx.session.events() where e.name == "melon.reconnected" || e.name == "melon.resync" { await load() }
            }
        }
    }

    private func load() async {
        let asked = dir
        if listed != asked { dirs = [] }
        loading = true
        error = nil
        do {
            let found = try await AgentFolders.list(ctx, asked)
            // An answer for a folder that has been left says nothing about this one.
            guard !Task.isCancelled, asked == dir else { return }
            dirs = found
            listed = asked
        } catch {
            guard !Task.isCancelled, asked == dir else { return }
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
