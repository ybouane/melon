import SwiftUI
import QuickLook

/// The download under way over the page, as Safari shows it: the file, its progress and a stop button; once done,
/// "Downloaded" with Open (Quick Look) for a few seconds. Tapping it opens Downloads; swiping it down lets it go.
struct DownloadToast: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var preview: URL?
    @State private var dragY: CGFloat = 0

    var body: some View {
        let item = model.downloads.toastItem
        ZStack {
            if let item {
                toast(item)
                    .offset(y: dragY)
                    .gesture(DragGesture(minimumDistance: 8)
                        .onChanged { dragY = max(0, $0.translation.height) }
                        .onEnded { v in
                            if v.translation.height > 30 { model.downloads.dismissToast(item.id) }
                            withAnimation(.spring(duration: 0.3)) { dragY = 0 }
                        })
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                    // It stays while the file comes in, then a few seconds more.
                    .task(id: "\(item.id)-\(item.state.rawValue)") {
                        guard item.state != .running else { return }
                        if item.state == .finished { Haptics.success() }
                        try? await Task.sleep(for: .seconds(item.state == .finished ? 5 : 4))
                        model.downloads.dismissToast(item.id)
                    }
            }
        }
        .animation(reduceMotion ? .easeInOut(duration: 0.15) : .spring(duration: 0.4, bounce: 0.2), value: item?.id)
        .animation(.easeInOut(duration: 0.2), value: item?.state)
        .padding(.horizontal, 20)
        .quickLookPreview($preview)
    }

    private func toast(_ item: DownloadManager.Item) -> some View {
        HStack(spacing: 12) {
            icon(item)
                .frame(width: 32, height: 32)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.filename).font(.subheadline.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                Text(item.toastText).font(.caption).foregroundStyle(item.state == .failed ? .red : .secondary).lineLimit(1)
                    .contentTransition(.numericText())
            }
            Spacer(minLength: 8)
            switch item.state {
            case .running:
                Button { model.downloads.cancel(item) } label: {
                    Image(systemName: "xmark").font(.subheadline.weight(.semibold)).frame(width: 36, height: 36)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Stop Download")
            case .finished:
                Button {
                    preview = item.fileURL
                    model.downloads.markSeen()
                    model.downloads.dismissToast(item.id)
                } label: {
                    Text("Open").font(.subheadline.weight(.semibold)).padding(.horizontal, 14).frame(minHeight: 36)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .capsule)
            default:
                EmptyView()
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 8)
        .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        .contentShape(.rect(cornerRadius: 22))
        .onTapGesture {
            model.downloads.dismissToast(item.id)
            model.downloads.markSeen()
            model.sheet = .downloads
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("download-toast")
    }

    @ViewBuilder private func icon(_ item: DownloadManager.Item) -> some View {
        switch item.state {
        case .running:
            ZStack {
                Circle().stroke(.quaternary, lineWidth: 3)
                Circle().trim(from: 0, to: max(0.03, item.fraction))
                    .stroke(.tint, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .animation(.linear(duration: 0.4), value: item.fraction)
                Image(systemName: "arrow.down").font(.caption.weight(.bold)).foregroundStyle(.tint)
            }
            .padding(3)
        case .finished:
            Image(systemName: "checkmark.circle.fill").font(.title2).foregroundStyle(.green)
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill").font(.title3).foregroundStyle(.red)
        case .cancelled:
            Image(systemName: "xmark.circle.fill").font(.title2).foregroundStyle(.secondary)
        }
    }
}

extension View {
    /// "Do you want to download “x.zip”?", as Safari asks, for the download waiting on the person.
    func downloadPrompt(_ downloads: DownloadManager) -> some View {
        let request = downloads.request
        return alert(
            request?.title ?? "",
            // Its buttons answer it; the next download waiting (if any) is asked right after.
            isPresented: Binding(get: { downloads.request != nil }, set: { _ in }),
            presenting: request
        ) { r in
            Button("Cancel", role: .cancel) { downloads.answer(r, download: false) }
            Button("Download") { downloads.answer(r, download: true) }
        } message: { r in
            Text(r.message)
        }
    }
}
