import AVKit
import ImageIO
import PDFKit
import Photos
import QuickLook
import SwiftUI
import UIKit
import WebKit
import MelonKit

// MARK: - Images

/// A zoomable, pannable image: pinch, double-tap to zoom in/out, centered when smaller than the screen. Huge images
/// are downsampled to what a phone can show; animated GIF/WebP/APNG play.
struct ZoomableImageView: UIViewRepresentable {
    let image: UIImage

    func makeUIView(context: Context) -> ZoomingScrollView {
        let v = ZoomingScrollView()
        v.setImage(image)
        return v
    }

    func updateUIView(_ v: ZoomingScrollView, context: Context) {
        if v.imageView.image !== image { v.setImage(image) }
    }

    /// Decode an image file, downsampled so its long side is at most `maxPixels`, keeping animation frames.
    nonisolated static func load(_ url: URL, maxPixels: Int = 4096) -> UIImage? {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let count = CGImageSourceGetCount(src)
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        if count > 1 {
            var frames: [UIImage] = []
            var duration: Double = 0
            for i in 0..<min(count, 300) {
                guard let cg = CGImageSourceCreateThumbnailAtIndex(src, i, opts as CFDictionary) else { continue }
                frames.append(UIImage(cgImage: cg))
                duration += frameDelay(src, i)
            }
            if frames.count > 1 { return UIImage.animatedImage(with: frames, duration: max(duration, 0.1)) }
            return frames.first
        }
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }

    nonisolated private static func frameDelay(_ src: CGImageSource, _ i: Int) -> Double {
        guard let props = CGImageSourceCopyPropertiesAtIndex(src, i, nil) as? [CFString: Any] else { return 0.1 }
        for key in [kCGImagePropertyGIFDictionary, kCGImagePropertyPNGDictionary, kCGImagePropertyWebPDictionary] {
            if let d = props[key] as? [CFString: Any] {
                let v = (d[kCGImagePropertyGIFUnclampedDelayTime] ?? d[kCGImagePropertyGIFDelayTime]
                         ?? d[kCGImagePropertyAPNGUnclampedDelayTime] ?? d[kCGImagePropertyAPNGDelayTime]
                         ?? d[kCGImagePropertyWebPUnclampedDelayTime] ?? d[kCGImagePropertyWebPDelayTime]) as? Double
                if let v, v > 0.011 { return v }
            }
        }
        return 0.1
    }
}

final class ZoomingScrollView: UIScrollView, UIScrollViewDelegate {
    let imageView = UIImageView()
    private var fittedFor: CGSize = .zero

    init() {
        super.init(frame: .zero)
        delegate = self
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        decelerationRate = .fast
        contentInsetAdjustmentBehavior = .never
        backgroundColor = .secondarySystemBackground
        imageView.contentMode = .scaleAspectFit
        imageView.isAccessibilityElement = true
        imageView.accessibilityLabel = L("Image preview")
        imageView.accessibilityIdentifier = "image-preview"
        addSubview(imageView)
        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func setImage(_ image: UIImage) {
        imageView.image = image
        imageView.frame = CGRect(origin: .zero, size: image.size)
        contentSize = image.size
        fittedFor = .zero
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let img = imageView.image, img.size.width > 0, img.size.height > 0, bounds.width > 0 else { return }
        if fittedFor != bounds.size {
            fittedFor = bounds.size
            let fit = min(bounds.width / img.size.width, bounds.height / img.size.height)
            minimumZoomScale = min(fit, 1)
            maximumZoomScale = max(fit * 6, 4)
            zoomScale = minimumZoomScale
        }
        center()
    }

    private func center() {
        let w = imageView.frame.width, h = imageView.frame.height
        contentInset = UIEdgeInsets(top: max(0, (bounds.height - h) / 2), left: max(0, (bounds.width - w) / 2), bottom: 0, right: 0)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }
    func scrollViewDidZoom(_ scrollView: UIScrollView) { center() }

    @objc private func doubleTapped(_ g: UITapGestureRecognizer) {
        if zoomScale > minimumZoomScale * 1.01 {
            setZoomScale(minimumZoomScale, animated: true)
        } else {
            let p = g.location(in: imageView)
            let scale = min(maximumZoomScale, minimumZoomScale * 3)
            let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
            zoom(to: CGRect(x: p.x - size.width / 2, y: p.y - size.height / 2, width: size.width, height: size.height), animated: true)
        }
    }
}

// MARK: - SVG (WebKit, scripts off)

struct SVGView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false
        web.backgroundColor = .secondarySystemBackground
        web.scrollView.backgroundColor = .secondarySystemBackground
        web.accessibilityLabel = L("Image preview")
        web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {}
}

// MARK: - Video and audio

/// The system player for a video or audio file, from a local copy or streamed from the computer (`RemoteMediaStream`).
/// SwiftUI's VideoPlayer, not an AVPlayerViewController child: that one kept the navigation bar's Back from leaving.
struct MediaPlayerView: View {
    let player: AVPlayer
    @State private var fullScreen = FullScreenVideo()

    var body: some View {
        VideoPlayer(player: player)
            .background(.black)
            .accessibilityIdentifier("media-player")
            .onAppear {
                try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
                fullScreen.follow(player)
                player.play()
            }
            .onDisappear {
                fullScreen.stop()
                player.pause()
            }
    }

    /// Whether AVFoundation can play the file (WebM, MKV and some codecs it can't).
    static func isPlayable(_ asset: AVAsset) async -> Bool {
        (try? await asset.load(.isPlayable)) ?? false
    }
}

/// Puts a video full screen each time it is started (sound alone stays where it is). Closing it goes back to the
/// player in the file, which keeps playing.
@MainActor
private final class FullScreenVideo {
    private var watch: NSKeyValueObservation?
    private weak var shown: AVPlayerViewController?

    func follow(_ player: AVPlayer) {
        watch = player.observe(\.rate, options: [.old, .new]) { [weak self, weak player] _, change in
            guard change.oldValue == 0, (change.newValue ?? 0) > 0 else { return }
            Task { @MainActor in
                guard let self, let player else { return }
                await self.present(player)
            }
        }
    }

    func stop() { watch = nil }

    private func present(_ player: AVPlayer) async {
        guard shown?.presentingViewController == nil,
              let tracks = try? await player.currentItem?.asset.loadTracks(withMediaType: .video), !tracks.isEmpty,
              shown?.presentingViewController == nil, watch != nil else { return }
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        guard var top = scene?.keyWindow?.rootViewController else { return }
        while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
        let controller = AVPlayerViewController()
        controller.player = player
        // Over, not instead of: the file's view stays, so it doesn't stop its player as if it had been left.
        controller.modalPresentationStyle = .overFullScreen
        shown = controller
        top.present(controller, animated: true)
    }
}

// MARK: - PDF

struct PDFPreview: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> PDFView {
        let v = PDFView()
        v.autoScales = true
        v.displayMode = .singlePageContinuous
        v.displayDirection = .vertical
        v.backgroundColor = .secondarySystemBackground
        v.document = PDFDocument(url: url)
        v.accessibilityIdentifier = "pdf-preview"
        return v
    }

    func updateUIView(_ v: PDFView, context: Context) {}
}

// MARK: - QuickLook (Office, iWork, RTF, USDZ, big text…)

struct QuickLookPreview: UIViewControllerRepresentable {
    let url: URL

    static func canPreview(_ url: URL) -> Bool { QLPreviewController.canPreview(url as NSURL) }

    func makeCoordinator() -> Source { Source(url: url) }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let vc = QLPreviewController()
        vc.dataSource = context.coordinator
        return vc
    }

    func updateUIViewController(_ vc: QLPreviewController, context: Context) {
        if context.coordinator.url != url { context.coordinator.url = url; vc.reloadData() }
    }

    final class Source: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
}

// MARK: - Saving

/// "Save to Files": the system export picker, copying the file.
struct DocumentExporter: UIViewControllerRepresentable {
    let url: URL
    var onDone: (Bool) -> Void = { _ in }

    func makeCoordinator() -> Coordinator { Coordinator(onDone: onDone) }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ vc: UIDocumentPickerViewController, context: Context) {}

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let onDone: (Bool) -> Void
        init(onDone: @escaping (Bool) -> Void) { self.onDone = onDone }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { onDone(true) }
        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { onDone(false) }
    }
}

/// Not on the main actor: Photos runs the change block on a queue of its own, and a main-actor closure there traps
/// (the "Save Video" crash).
nonisolated enum PhotoSaver {
    enum Failure: LocalizedError {
        case denied, incompatible
        var errorDescription: String? {
            switch self {
            case .denied: L("Melon isn't allowed to add to your photo library. You can allow it in Settings ▸ Privacy ▸ Photos.")
            case .incompatible: L("Photos can't store this kind of file.")
            }
        }
    }

    /// Add an image or video file to the library (asks for add-only access the first time).
    static func save(_ url: URL, isVideo: Bool) async throws {
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard status == .authorized || status == .limited else { throw Failure.denied }
        if isVideo, !UIVideoAtPathIsCompatibleWithSavedPhotosAlbum(url.path) { throw Failure.incompatible }
        try await PHPhotoLibrary.shared().performChanges {
            let req = PHAssetCreationRequest.forAsset()
            let opts = PHAssetResourceCreationOptions()
            opts.originalFilename = url.lastPathComponent
            req.addResource(with: isVideo ? .video : .photo, fileURL: url, options: opts)
        }
    }
}

/// Download progress, cancelable.
struct DownloadProgressView: View {
    var name: String
    var received: Int64
    var total: Int64
    var cancel: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: "arrow.down.circle")
                .font(.system(size: 40, weight: .light))
                .foregroundStyle(.secondary)
            Text(L("Downloading {name}", ["name": name])).font(.headline).lineLimit(2).multilineTextAlignment(.center)
            Group {
                if total > 0 { ProgressView(value: min(1, Double(received) / Double(total))) } else { IndeterminateBar() }
            }
            .frame(maxWidth: 260)
            Text(total > 0
                 ? "\(ByteCountFormatter.string(fromByteCount: received, countStyle: .file)) of \(ByteCountFormatter.string(fromByteCount: total, countStyle: .file))"
                 : ByteCountFormatter.string(fromByteCount: received, countStyle: .file))
                .font(.footnote.monospacedDigit())
                .foregroundStyle(.secondary)
            Button(L("Cancel"), role: .cancel, action: cancel).buttonStyle(.glass)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
    }
}
