import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import MelonKit

extension View {
    /// The progress card, the Save to Files and Share sheets, and errors of `actions`.
    func fileActions(_ actions: FileActions) -> some View {
        modifier(FileActionsPresenter(actions: actions))
    }
}

private struct FileActionsPresenter: ViewModifier {
    @Bindable var actions: FileActions

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .bottom) {
                if let t = actions.transfer {
                    TransferCard(transfer: t) { actions.cancel() }
                        .padding(.horizontal, 16)
                        .padding(.bottom, 12)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.spring(duration: 0.35), value: actions.transfer == nil)
            .sheet(item: $actions.exportURL) { item in
                DocumentExporter(url: item.url).ignoresSafeArea()
            }
            .sheet(item: $actions.shareURL) { item in
                ActivityView(items: [item.url]).presentationDetents([.medium, .large])
            }
            .alert(L("Files"), isPresented: Binding(get: { actions.message != nil }, set: { if !$0 { actions.message = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(actions.message ?? "") }
    }
}

private struct TransferCard: View {
    let transfer: FileActions.Transfer
    let cancel: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text(transfer.title).font(.subheadline.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                if transfer.total > 0 { ProgressView(value: min(1, Double(transfer.done) / Double(transfer.total))) } else { IndeterminateBar() }
                Text(transfer.total > 0
                     ? "\(bytes(transfer.done)) of \(bytes(transfer.total))"
                     : bytes(transfer.done))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Button(action: cancel) {
                Image(systemName: "xmark").font(.subheadline.weight(.semibold)).frame(width: 36, height: 36)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("Stop"))
        }
        .padding(14)
        .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("transfer-card")
    }

    private func bytes(_ n: Int64) -> String { ByteCountFormatter.string(fromByteCount: n, countStyle: .file) }
}

/// A photo or video picked in Photos, copied to a temporary file with its original name.
struct PickedMedia: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { try PickedMedia(copying: $0.file) }
        FileRepresentation(importedContentType: .image) { try PickedMedia(copying: $0.file) }
    }

    init(copying file: URL) throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: "Uploads/\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let dest = dir.appending(path: file.lastPathComponent)
        try FileManager.default.copyItem(at: file, to: dest)
        url = dest
    }
}
