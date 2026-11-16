import AppKit
import AVFoundation
import ScreenCaptureKit
import Combine

/// Native, hardware-accelerated screen recording (PLAN.md screenshot/recording feature) built on
/// ScreenCaptureKit + AVAssetWriter — the same pipeline macOS's own screen recorder uses, so it is
/// clean and performant (GPU-composited frames, H.264 hardware encode, no per-frame CPU readback).
///
/// Three scopes mirror the user's ask of "pick what to record": a single TAB (the active page's
/// window, cropped to the web-content region so the surrounding chrome is excluded), the whole WINDOW,
/// or the full DISPLAY. The floating HUD shows elapsed time and a stop control; on stop we finalize an
/// .mp4 and hand it back for save/reveal.
@available(macOS 13.0, *)
@MainActor
final class ScreenRecorder: NSObject, ObservableObject {
    static let shared = ScreenRecorder()

    @Published private(set) var isRecording = false
    @Published private(set) var elapsed: TimeInterval = 0

    enum Scope { case tab, window, display }

    private var stream: SCStream?
    private var output: StreamOutput?
    private var sink: RecordingSink?
    private var outputURL: URL?
    private var startDate: Date?
    private var ticker: Timer?
    private let sampleQueue = DispatchQueue(label: "surf.melon.screenrecorder.samples")
    /// Strong-held: SCStreamConfiguration.backgroundColor is `unowned(unsafe)`, so the CGColor must be
    /// retained for the stream's lifetime or it dangles.
    private let captureBackground = CGColor(srgbRed: 0x10 / 255, green: 0x10 / 255, blue: 0x12 / 255, alpha: 1)

    var formattedElapsed: String {
        let s = Int(elapsed)
        return String(format: "%d:%02d", s / 60, s % 60)
    }

    // MARK: - Start

    /// Begin recording. `window` is the on-screen NSWindow to capture; `contentRect` (in that window's
    /// coordinates, top-left origin) crops to the web-content area when scope == .tab.
    func start(scope: Scope, window: NSWindow?, contentRect: CGRect?) async throws {
        guard !isRecording else { return }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)

        let filter: SCContentFilter
        var captureSize: CGSize
        var crop: CGRect?
        let scale = window?.backingScaleFactor ?? (NSScreen.main?.backingScaleFactor ?? 2)

        switch scope {
        case .tab, .window:
            guard let win = window,
                  let scWindow = content.windows.first(where: { $0.windowID == CGWindowID(win.windowNumber) }) else {
                throw RecorderError.windowNotFound
            }
            filter = SCContentFilter(desktopIndependentWindow: scWindow)
            captureSize = scWindow.frame.size
            if scope == .tab, let c = contentRect { crop = c }
        case .display:
            guard let screen = window?.screen ?? NSScreen.main,
                  let did = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID,
                  let scDisplay = content.displays.first(where: { $0.displayID == did }) else {
                throw RecorderError.displayNotFound
            }
            filter = SCContentFilter(display: scDisplay, excludingWindows: [])
            captureSize = CGSize(width: scDisplay.width, height: scDisplay.height)
        }

        let config = SCStreamConfiguration()
        config.showsCursor = true
        config.minimumFrameInterval = CMTime(value: 1, timescale: 60)
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.queueDepth = 6
        // The window's rounded corners are transparent; H.264 has no alpha, so those pixels would encode
        // as pure BLACK. Compositing the stream over an OPAQUE dark canvas (the app's backing tone) makes
        // the corners blend into the app instead of showing hard black notches. (Tab scope additionally
        // flattens the card so its capture is a clean rectangle — see RecordingController.)
        config.backgroundColor = captureBackground

        // Crop to the page region for tab scope (ScreenCaptureKit's sourceRect is 14+; below that we
        // record the whole window — still correct, just includes the surrounding chrome).
        var pixelSize = CGSize(width: captureSize.width * scale, height: captureSize.height * scale)
        if #available(macOS 14.0, *), let crop {
            config.sourceRect = crop
            pixelSize = CGSize(width: crop.width * scale, height: crop.height * scale)
        }
        // Encoders want even dimensions.
        let w = Int(pixelSize.width.rounded(.down)) & ~1
        let h = Int(pixelSize.height.rounded(.down)) & ~1
        config.width = max(w, 2)
        config.height = max(h, 2)

        let url = Self.makeOutputURL()
        let sink = try RecordingSink(url: url, width: config.width, height: config.height)
        let out = StreamOutput(sink: sink)
        let stream = SCStream(filter: filter, configuration: config, delegate: out)
        try stream.addStreamOutput(out, type: .screen, sampleHandlerQueue: sampleQueue)

        self.sink = sink
        self.output = out
        self.stream = stream
        self.outputURL = url

        try await stream.startCapture()

        isRecording = true
        startDate = Date()
        elapsed = 0
        ticker = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, let s = self.startDate else { return }
                self.elapsed = Date().timeIntervalSince(s)
            }
        }
        RecordingHUD.shared.show()
    }

    // MARK: - Stop

    /// Stop recording and finalize the file. Returns the saved .mp4 URL (nil on failure).
    @discardableResult
    func stop() async -> URL? {
        guard isRecording else { NSLog("[Melon] recorder.stop: not recording"); return nil }
        isRecording = false
        ticker?.invalidate(); ticker = nil
        RecordingHUD.shared.hide()

        if let stream { try? await stream.stopCapture() }
        let ok = await sink?.finish() ?? false
        let url = outputURL
        stream = nil; output = nil; sink = nil; outputURL = nil
        let size = url.flatMap { try? FileManager.default.attributesOfItem(atPath: $0.path)[.size] as? Int } ?? 0
        NSLog("%@", "[Melon] recorder.stop: ok=\(ok) url=\(url?.lastPathComponent ?? "nil") size=\(size ?? 0)")
        return ok ? url : nil
    }

    // MARK: - Helpers

    private static func makeOutputURL() -> URL {
        var dir = FileManager.default.urls(for: .moviesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        // ~/Movies may not exist (e.g. an isolated HOME) — fall back to a temp dir we control.
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            if !FileManager.default.fileExists(atPath: dir.path) { dir = FileManager.default.temporaryDirectory }
        }
        let f = DateFormatter(); f.dateFormat = "yyyy-MM-dd 'at' HH.mm.ss"
        return dir.appendingPathComponent("Melon Recording \(f.string(from: Date())).mp4")
    }

    enum RecorderError: Error { case windowNotFound, displayNotFound, writerSetup }

    /// SCStreamOutput shim: forwards screen sample buffers to the sink and absorbs stream errors. Lives
    /// off the main actor (SCStream calls it on the sample queue).
    private final class StreamOutput: NSObject, SCStreamOutput, SCStreamDelegate {
        let sink: RecordingSink
        init(sink: RecordingSink) { self.sink = sink }
        func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
            guard type == .screen else { return }
            sink.append(sampleBuffer)
        }
        func stream(_ stream: SCStream, didStopWithError error: Error) {
            Task { @MainActor in _ = await ScreenRecorder.shared.stop() }
        }
    }
}

/// The AVAssetWriter half of the recorder, fully self-contained and confined to ScreenCaptureKit's
/// serial sample-handler queue (so its mutable state needs no extra locking). `@unchecked Sendable`
/// because SCStream guarantees serialized delivery and we only finalize after stopCapture() returns.
@available(macOS 13.0, *)
final class RecordingSink: @unchecked Sendable {
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let adaptor: AVAssetWriterInputPixelBufferAdaptor
    private var sessionStarted = false

    init(url: URL, width: Int, height: Int) throws {
        writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let settings: [String: Any] = [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: max(2_000_000, width * height * 8),
                AVVideoMaxKeyFrameIntervalKey: 60,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            ],
        ]
        input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else { throw ScreenRecorder.RecorderError.writerSetup }
        writer.add(input)
        adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: input,
            sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
        writer.startWriting()
    }

    /// Append one completed frame. Called only on the SCStream sample queue.
    func append(_ sampleBuffer: CMSampleBuffer) {
        guard CMSampleBufferDataIsReady(sampleBuffer),
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let statusRaw = attachments.first?[.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw), status == .complete else { return }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if !sessionStarted {
            writer.startSession(atSourceTime: pts)
            sessionStarted = true
        }
        guard input.isReadyForMoreMediaData, let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        adaptor.append(pb, withPresentationTime: pts)
    }

    /// Finalize the file. Safe to call after stopCapture() — no more frames will arrive.
    func finish() async -> Bool {
        guard writer.status == .writing else { return writer.status == .completed }
        input.markAsFinished()
        await writer.finishWriting()
        return writer.status == .completed
    }
}
