import AppKit
import AVFoundation

/// The webcam half of a screen recording: the camera is written to its own .mp4 beside the screen's, so the video
/// editor can place it (a circle or a rounded square, any corner, any size) and leave it out. While recording, a small
/// round bubble shows the camera over the window; it isn't part of the screen capture (the editor draws the camera).
///
/// Timing: both recordings stamp their frames on the host clock, so the editor learns how many seconds after the
/// screen's first frame the camera's began (`offset(fromScreenStart:)`).
@MainActor
final class CameraRecorder: NSObject {
    static let shared = CameraRecorder()

    /// Whether recordings include the camera (the record chooser's switch).
    static var enabled: Bool {
        get { UserDefaults.standard.bool(forKey: "melon.record.camera") }
        set { UserDefaults.standard.set(newValue, forKey: "melon.record.camera") }
    }

    private(set) var session: AVCaptureSession?
    private var sink: CameraSink?
    private var url: URL?
    private let queue = DispatchQueue(label: "surf.melon.camerarecorder")
    private let bubble = CameraBubble()

    /// Ask for the camera if macOS hasn't yet. Whether it may be used.
    static func requestAccess() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: return true
        case .notDetermined: return await AVCaptureDevice.requestAccess(for: .video)
        default: return false
        }
    }

    /// Start the camera and its file, and show the bubble over `window`. False when there's no camera to use.
    func start(over window: NSWindow?) async -> Bool {
        guard session == nil, await Self.requestAccess(),
              let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device) else { return false }
        let s = AVCaptureSession()
        s.beginConfiguration()
        s.sessionPreset = s.canSetSessionPreset(.hd1280x720) ? .hd1280x720 : .high
        guard s.canAddInput(input) else { return false }
        s.addInput(input)
        let out = AVCaptureVideoDataOutput()
        out.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
        out.alwaysDiscardsLateVideoFrames = true
        guard s.canAddOutput(out) else { return false }
        s.addOutput(out)
        s.commitConfiguration()

        let dims = CMVideoFormatDescriptionGetDimensions(device.activeFormat.formatDescription)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("melon-camera-\(UUID().uuidString).mp4")
        guard let sink = try? CameraSink(url: file, width: Int(dims.width), height: Int(dims.height),
                                         clock: s.synchronizationClock) else { return false }
        out.setSampleBufferDelegate(sink, queue: queue)
        self.session = s
        self.sink = sink
        self.url = file
        let session = s
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            queue.async { session.startRunning(); c.resume() }
        }
        bubble.show(session: s, over: window)
        return true
    }

    /// The bubble's window, so a full-screen capture can leave it out.
    var bubbleWindowNumber: Int? { bubble.windowNumber }

    /// Stop and finish the file. The camera's file and how many seconds after `screenStart` (host time) it began, or
    /// nil when nothing was recorded.
    func stop(screenStart: CMTime?) async -> (url: URL, offset: Double)? {
        bubble.hide()
        guard let session, let sink, let url else { return nil }
        self.session = nil; self.sink = nil; self.url = nil
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            queue.async { session.stopRunning(); c.resume() }
        }
        guard let first = await sink.finish() else { try? FileManager.default.removeItem(at: url); return nil }
        let offset = screenStart.map { CMTimeGetSeconds(CMTimeSubtract(first, $0)) } ?? 0
        return (url, offset.isFinite ? offset : 0)
    }
}

/// Writes camera frames to an .mp4; remembers the first frame's host time. Confined to the capture queue.
private final class CameraSink: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let clock: CMClock?
    private var first: CMTime?
    private var finished = false

    init(url: URL, width: Int, height: Int, clock: CMClock?) throws {
        writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width & ~1,
            AVVideoHeightKey: height & ~1,
            AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 4_000_000],
        ])
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else { throw ScreenRecorder.RecorderError.writerSetup }
        writer.add(input)
        self.clock = clock
        super.init()
        writer.startWriting()
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard !finished, writer.status == .writing else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if first == nil {
            writer.startSession(atSourceTime: pts)
            // On the host clock, the one the screen capture stamps its frames with.
            first = clock.map { CMSyncConvertTime(pts, from: $0, to: CMClockGetHostTimeClock()) } ?? pts
        }
        if input.isReadyForMoreMediaData { input.append(sampleBuffer) }
    }

    /// Finish the file (after the session stopped). The first frame's host time, or nil when there was none.
    func finish() async -> CMTime? {
        finished = true
        guard let first, writer.status == .writing else { writer.cancelWriting(); return nil }
        input.markAsFinished()
        await writer.finishWriting()
        return writer.status == .completed ? first : nil
    }
}

/// The round camera preview shown while recording: floats over the window's bottom-left corner, mirrored like a mirror,
/// and can be dragged anywhere. Never takes focus.
@MainActor
private final class CameraBubble {
    private var panel: NSPanel?
    var windowNumber: Int? { panel?.windowNumber }

    func show(session: AVCaptureSession, over window: NSWindow?) {
        hide()
        let d: CGFloat = 150
        let p = NSPanel(contentRect: NSRect(x: 0, y: 0, width: d, height: d), styleMask: [.borderless, .nonactivatingPanel],
                        backing: .buffered, defer: false)
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.level = .floating
        p.isMovableByWindowBackground = true
        p.hidesOnDeactivate = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let v = NSView(frame: NSRect(x: 0, y: 0, width: d, height: d))
        v.wantsLayer = true
        v.layer?.cornerRadius = d / 2
        v.layer?.masksToBounds = true
        v.layer?.borderWidth = 3
        v.layer?.borderColor = NSColor.white.withAlphaComponent(0.9).cgColor
        v.layer?.backgroundColor = NSColor.black.cgColor
        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = v.bounds
        if let c = preview.connection, c.isVideoMirroringSupported {
            c.automaticallyAdjustsVideoMirroring = false
            c.isVideoMirrored = true
        }
        v.layer?.insertSublayer(preview, at: 0)
        p.contentView = v
        let anchor = window?.frame ?? NSScreen.main?.visibleFrame ?? .zero
        p.setFrameOrigin(NSPoint(x: anchor.minX + 24, y: anchor.minY + 24))
        p.orderFrontRegardless()
        panel = p
    }

    func hide() {
        panel?.orderOut(nil)
        panel = nil
    }
}
