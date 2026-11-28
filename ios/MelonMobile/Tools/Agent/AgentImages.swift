import MelonKit
import SwiftUI
import UIKit

/// Images in a conversation (attachments, screenshots a step read, charts it wrote, files a reply names), read from the
/// Space's computer once each: the Space's files first, then through the session (an image elsewhere, like /tmp).
@MainActor
final class AgentImageLoader {
    private let ctx: ToolContext
    private let runId: String
    private var done: [AgentImageRef: UIImage] = [:]
    private var inflight: [AgentImageRef: Task<UIImage?, Never>] = [:]

    init(ctx: ToolContext, runId: String) {
        self.ctx = ctx
        self.runId = runId
    }

    func cached(_ r: AgentImageRef) -> UIImage? { done[r] }

    func load(_ r: AgentImageRef, cwd: String?) async -> UIImage? {
        if let img = done[r] { return img }
        if let t = inflight[r] { return await t.value }
        let session = ctx.session, spaceId = ctx.spaceId, runId = runId
        let t = Task<UIImage?, Never> {
            // A remote Space's link can be down for a moment: try again before giving up.
            for wait in [0.0, 1.5, 4] {
                if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
                if let img = await Self.fetch(r, cwd: cwd, session: session, spaceId: spaceId, runId: runId) { return img }
                if Task.isCancelled { return nil }
            }
            return nil
        }
        inflight[r] = t
        let img = await t.value
        inflight[r] = nil
        if let img { done[r] = img }
        return img
    }

    nonisolated private static func fetch(_ r: AgentImageRef, cwd: String?, session: RemoteSession, spaceId: String, runId: String) async -> UIImage? {
        if let d = r.data { return Data(base64Encoded: d).flatMap(UIImage.init(data:)) }
        if let ref = r.ref {
            let j = try? await session.call("agents.media", ["runId": .string(runId), "ref": .string(ref)])
            return j?["dataUrl"]?.string.flatMap(image(dataURL:))
        }
        guard let path = r.path else { return nil }
        let rel = cwd.flatMap { path.hasPrefix($0 + "/") ? String(path.dropFirst($0.count + 1)) : nil } ?? path
        if let j = try? await session.call("fs.readBase64", ["spaceId": .string(spaceId), "path": .string(rel)]),
           let b = j["dataBase64"]?.string, let img = Data(base64Encoded: b).flatMap(UIImage.init(data:)) { return img }
        let j = try? await session.call("agents.readImage", ["runId": .string(runId), "path": .string(path)])
        return j?["dataUrl"]?.string.flatMap(image(dataURL:))
    }

    nonisolated private static func image(dataURL: String) -> UIImage? {
        guard let comma = dataURL.firstIndex(of: ",") else { return nil }
        return Data(base64Encoded: String(dataURL[dataURL.index(after: comma)...])).flatMap(UIImage.init(data:))
    }
}

/// A row of image thumbnails; a tap opens them full screen as one gallery. One that can't be read shows its name, or is
/// left out when the images were only guessed at (`hideMissing`: paths a reply names).
struct AgentImageStrip: View {
    let refs: [AgentImageRef]
    let model: AgentConversationModel
    let cwd: String?
    var height: CGFloat = 120
    var trailing = false
    var hideMissing = false
    @State private var images: [AgentImageRef: UIImage] = [:]
    @State private var missing: Set<AgentImageRef> = []
    @State private var viewing: Int?

    var body: some View {
        let shown = refs.filter { !(hideMissing && missing.contains($0)) }
        if !shown.isEmpty {
            Group {
                if trailing {
                    // A message's attachments sit under it, on the right (they wrap instead of scrolling).
                    WrapLayout(spacing: 8) { ForEach(shown, id: \.self) { r in thumb(r) } }
                        .frame(maxWidth: .infinity, alignment: .trailing)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) { ForEach(shown, id: \.self) { r in thumb(r) } }
                    }
                    .scrollDisabled(shown.count < 2)
                    .scrollClipDisabled()
                    .frame(height: height)
                }
            }
            .task(id: refs) { await loadAll() }
            .fullScreenCover(isPresented: Binding(get: { viewing != nil }, set: { if !$0 { viewing = nil } })) {
                let loaded = refs.compactMap { r in images[r].map { (r, $0) } }
                AgentImageViewer(items: loaded, start: viewing ?? 0)
            }
        }
    }

    @ViewBuilder private func thumb(_ r: AgentImageRef) -> some View {
        if let img = images[r] {
            Button {
                let loaded = refs.filter { images[$0] != nil }
                viewing = loaded.firstIndex(of: r) ?? 0
            } label: {
                Image(uiImage: img).resizable().scaledToFill()
                    .frame(width: min(height * 1.6, max(height * 0.75, height * img.size.width / max(img.size.height, 1))), height: height)
                    .clipShape(.rect(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(.primary.opacity(0.08), lineWidth: 0.5))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Image \(r.label)")
            .accessibilityHint("Opens it full screen")
        } else if missing.contains(r) {
            Label(r.label, systemImage: "photo")
                .font(.caption).foregroundStyle(.secondary)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(.quaternary.opacity(0.5), in: .capsule)
                .frame(height: height)
        } else {
            RoundedRectangle(cornerRadius: 12, style: .continuous).fill(.quaternary.opacity(0.5))
                .frame(width: height * 1.3, height: height)
                .overlay(ProgressView().controlSize(.small))
        }
    }

    private func loadAll() async {
        let loader = model.images
        for r in refs where images[r] == nil { if let c = loader.cached(r) { images[r] = c } }
        for r in refs where images[r] == nil {
            if Task.isCancelled { return }
            if let img = await loader.load(r, cwd: cwd) { images[r] = img } else { missing.insert(r) }
        }
    }
}

/// Images full screen: swipe through them, pinch or double-tap to zoom, share, Done to close.
struct AgentImageViewer: View {
    let items: [(AgentImageRef, UIImage)]
    let start: Int
    @State private var page = 0
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            TabView(selection: $page) {
                ForEach(items.indices, id: \.self) { i in
                    ZoomableImage(image: items[i].1).tag(i)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: items.count > 1 ? .automatic : .never))
            .background(.black)
            .ignoresSafeArea(edges: .bottom)
            .navigationTitle(items.indices.contains(page) ? items[page].0.label : "")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("Done") { dismiss() } }
                if items.indices.contains(page) {
                    ToolbarItem(placement: .topBarTrailing) {
                        ShareLink(item: Image(uiImage: items[page].1), preview: SharePreview(items[page].0.label, image: Image(uiImage: items[page].1)))
                    }
                }
            }
        }
        .preferredColorScheme(.dark)
        .onAppear { page = min(start, max(0, items.count - 1)) }
    }
}

private struct ZoomableImage: View {
    let image: UIImage
    @State private var scale: CGFloat = 1
    @State private var base: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var dragBase: CGSize = .zero

    var body: some View {
        Image(uiImage: image).resizable().scaledToFit()
            .scaleEffect(scale)
            .offset(offset)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(.rect)
            .gesture(MagnifyGesture()
                .onChanged { v in scale = min(6, max(1, base * v.magnification)) }
                .onEnded { _ in
                    base = scale
                    if scale <= 1 { withAnimation(.snappy) { offset = .zero; dragBase = .zero } }
                })
            .simultaneousGesture(scale > 1 ? DragGesture()
                .onChanged { v in offset = CGSize(width: dragBase.width + v.translation.width, height: dragBase.height + v.translation.height) }
                .onEnded { _ in dragBase = offset } : nil)
            .onTapGesture(count: 2) {
                withAnimation(.snappy) {
                    if scale > 1 { scale = 1; base = 1; offset = .zero; dragBase = .zero } else { scale = 2.5; base = 2.5 }
                }
            }
            .accessibilityLabel("Image")
    }
}
