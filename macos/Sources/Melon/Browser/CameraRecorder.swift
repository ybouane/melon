import AppKit
import AVFoundation
import SwiftUI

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

    /// The camera to record (its unique id); nil or missing → the system default.
    static var cameraId: String? {
        get { UserDefaults.standard.string(forKey: "melon.record.cameraId") }
        set { UserDefaults.standard.set(newValue, forKey: "melon.record.cameraId") }
    }
    /// The microphone recorded with the camera: its unique id, `noMic` for none, nil → the system default.
    static var micId: String? {
        get { UserDefaults.standard.string(forKey: "melon.record.micId") }
        set { UserDefaults.standard.set(newValue, forKey: "melon.record.micId") }
    }
    static let noMic = "none"

    /// The cameras macOS offers (built-in, external, Continuity Camera).
    static func cameras() -> [AVCaptureDevice] {
        var types: [AVCaptureDevice.DeviceType] = [.builtInWideAngleCamera]
        if #available(macOS 14.0, *) { types += [.external, .continuityCamera] } else { types.append(.externalUnknown) }
        return AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .video, position: .unspecified).devices
    }
    /// The microphones macOS offers.
    static func microphones() -> [AVCaptureDevice] {
        let types: [AVCaptureDevice.DeviceType]
        if #available(macOS 14.0, *) { types = [.microphone] } else { types = [.builtInMicrophone, .externalUnknown] }
        return AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .audio, position: .unspecified).devices
    }
    /// The camera `cameraId` names, or the default.
    static func chosenCamera() -> AVCaptureDevice? {
        cameraId.flatMap { AVCaptureDevice(uniqueID: $0) } ?? AVCaptureDevice.default(for: .video)
    }
    /// The microphone `micId` names, the default, or nil for none.
    static func chosenMicrophone() -> AVCaptureDevice? {
        if micId == noMic { return nil }
        return micId.flatMap { AVCaptureDevice(uniqueID: $0) } ?? AVCaptureDevice.default(for: .audio)
    }

    private(set) var session: AVCaptureSession?
    private var sink: CameraSink?
    private var url: URL?
    private let queue = DispatchQueue(label: "surf.melon.camerarecorder")
    private let bubble = CameraBubble()

    /// Ask for the microphone if macOS hasn't yet. Whether it may be used.
    static func requestMicAccess() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return true
        case .notDetermined: return await AVCaptureDevice.requestAccess(for: .audio)
        default: return false
        }
    }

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
        await CameraPreview.shared.stopAndWait()   // the chooser's preview holds the camera
        guard session == nil, await Self.requestAccess(),
              let device = Self.chosenCamera(),
              let input = try? AVCaptureDeviceInput(device: device) else { return false }
        // The microphone goes into the camera's file (the editor mixes it into the export); without access, none.
        var mic = Self.chosenMicrophone()
        if mic != nil, !(await Self.requestMicAccess()) { mic = nil }
        let s = AVCaptureSession()
        s.beginConfiguration()
        guard s.canAddInput(input) else { return false }
        s.addInput(input)
        // 1280×720 at 30 fps: the camera is a bubble in the corner, more is only work for the encoder.
        let hd = s.canSetSessionPreset(.hd1280x720)
        s.sessionPreset = hd ? .hd1280x720 : .high
        let out = AVCaptureVideoDataOutput()
        // The camera's own 4:2:0 format, straight to the encoder (no conversion to BGRA and back).
        var video: [String: Any] = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
        if hd { video[kCVPixelBufferWidthKey as String] = 1280; video[kCVPixelBufferHeightKey as String] = 720 }
        out.videoSettings = video
        out.alwaysDiscardsLateVideoFrames = true
        guard s.canAddOutput(out) else { return false }
        s.addOutput(out)
        var audioOut: AVCaptureAudioDataOutput?
        if let mic, let micInput = try? AVCaptureDeviceInput(device: mic), s.canAddInput(micInput) {
            let a = AVCaptureAudioDataOutput()
            // One known format for the writer: 48 kHz mono float PCM, whatever the microphone gives.
            a.audioSettings = [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 1,
                               AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true,
                               AVLinearPCMIsNonInterleaved: false, AVLinearPCMIsBigEndianKey: false]
            if s.canAddOutput(a) { s.addInput(micInput); s.addOutput(a); audioOut = a }
        }
        s.commitConfiguration()
        Self.lockFrameRate(device, fps: 30)   // after the preset has chosen the format (a preset change resets the rate)

        let native = CMVideoFormatDescriptionGetDimensions(device.activeFormat.formatDescription)
        let dims = hd ? CMVideoDimensions(width: 1280, height: 720) : native
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("melon-camera-\(UUID().uuidString).mp4")
        guard let sink = try? CameraSink(url: file, width: Int(dims.width), height: Int(dims.height),
                                         clock: s.synchronizationClock, audio: audioOut != nil) else { return false }
        out.setSampleBufferDelegate(sink, queue: queue)
        audioOut?.setSampleBufferDelegate(sink, queue: queue)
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

    /// Hold the camera at `fps` (when its format can), instead of whatever rate it picks.
    private static func lockFrameRate(_ device: AVCaptureDevice, fps: Int) {
        let d = CMTime(value: 1, timescale: CMTimeScale(fps))
        guard device.activeFormat.videoSupportedFrameRateRanges.contains(where: { $0.minFrameDuration <= d && d <= $0.maxFrameDuration }),
              (try? device.lockForConfiguration()) != nil else { return }
        device.activeVideoMinFrameDuration = d
        device.activeVideoMaxFrameDuration = d
        device.unlockForConfiguration()
    }

    /// The bubble's window, so a full-screen capture can leave it out.
    var bubbleWindowNumber: Int? { bubble.windowNumber }

    /// Stop and finish the file. The camera's file, how many seconds after `screenStart` (host time) it began, and where
    /// its bubble was on screen when it stopped (the editor starts the camera there); nil when nothing was recorded.
    func stop(screenStart: CMTime?) async -> (url: URL, offset: Double, bubble: NSRect?)? {
        let bubbleFrame = bubble.frame
        bubble.hide()
        guard let session, let sink, let url else { return nil }
        self.session = nil; self.sink = nil; self.url = nil
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            queue.async { session.stopRunning(); c.resume() }
        }
        guard let first = await sink.finish() else { try? FileManager.default.removeItem(at: url); return nil }
        let offset = screenStart.map { CMTimeGetSeconds(CMTimeSubtract(first, $0)) } ?? 0
        return (url, offset.isFinite ? offset : 0, bubbleFrame)
    }
}

/// Writes camera frames (and the microphone, when there is one) to an .mp4; remembers the first frame's host time.
/// Confined to the capture queue.
private final class CameraSink: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, AVCaptureAudioDataOutputSampleBufferDelegate,
                                @unchecked Sendable {
    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let audioInput: AVAssetWriterInput?
    private let clock: CMClock?
    private var first: CMTime?
    private var firstSource: CMTime?
    private var finished = false

    init(url: URL, width: Int, height: Int, clock: CMClock?, audio: Bool) throws {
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
        var a: AVAssetWriterInput?
        if audio {
            let ai = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 128_000,
            ])
            ai.expectsMediaDataInRealTime = true
            if writer.canAdd(ai) { writer.add(ai); a = ai }
        }
        audioInput = a
        self.clock = clock
        super.init()
        writer.startWriting()
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard !finished, writer.status == .writing else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if let fmt = CMSampleBufferGetFormatDescription(sampleBuffer), CMFormatDescriptionGetMediaType(fmt) == kCMMediaType_Audio {
            // Sound from before the first picture is dropped (the file starts with the camera).
            guard let audioInput, let firstSource, CMTimeCompare(pts, firstSource) >= 0, audioInput.isReadyForMoreMediaData else { return }
            audioInput.append(sampleBuffer)
            return
        }
        if first == nil {
            writer.startSession(atSourceTime: pts)
            firstSource = pts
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
        audioInput?.markAsFinished()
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
    var frame: NSRect? { panel?.frame }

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

/// The live camera thumbnail in the record chooser: its own capture session on the chosen camera, stopped before a
/// recording starts (one app can't hold the camera twice cleanly) and when the chooser closes.
@MainActor
final class CameraPreview: ObservableObject {
    static let shared = CameraPreview()
    @Published private(set) var session: AVCaptureSession?
    private let queue = DispatchQueue(label: "surf.melon.camerapreview")

    /// Show the chosen camera (restarting on another camera). Asks for access the first time.
    func start() {
        Task { @MainActor in
            guard await CameraRecorder.requestAccess(), let device = CameraRecorder.chosenCamera(),
                  let input = try? AVCaptureDeviceInput(device: device) else { stop(); return }
            stop()
            let s = AVCaptureSession()
            s.beginConfiguration()
            if s.canSetSessionPreset(.low) { s.sessionPreset = .low }
            guard s.canAddInput(input) else { return }
            s.addInput(input)
            s.commitConfiguration()
            session = s
            queue.async { s.startRunning() }
        }
    }

    /// Stop and release the camera, off the main thread (stopping a camera takes a moment; waiting for it here froze
    /// the window).
    func stop() {
        guard let s = session else { return }
        session = nil
        queue.async { s.stopRunning() }
    }

    /// Stop it and wait until the camera is free, so a recording can take it right after.
    func stopAndWait() async {
        let s = session
        session = nil
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            queue.async { s?.stopRunning(); c.resume() }
        }
    }
}

/// The preview layer for `CameraPreview`, mirrored like a mirror.
struct CameraPreviewView: NSViewRepresentable {
    let session: AVCaptureSession?
    func makeNSView(context: Context) -> NSView {
        let v = NSView()
        v.wantsLayer = true
        v.layer?.backgroundColor = NSColor.black.cgColor
        return v
    }
    func updateNSView(_ v: NSView, context: Context) {
        let existing = v.layer?.sublayers?.compactMap { $0 as? AVCaptureVideoPreviewLayer }.first
        if existing?.session === session { existing?.frame = v.bounds; return }
        existing?.removeFromSuperlayer()
        guard let session else { return }
        let l = AVCaptureVideoPreviewLayer(session: session)
        l.videoGravity = .resizeAspectFill
        l.frame = v.bounds
        l.autoresizingMask = [.layerWidthSizable, .layerHeightSizable]
        if let c = l.connection, c.isVideoMirroringSupported {
            c.automaticallyAdjustsVideoMirroring = false
            c.isVideoMirrored = true
        }
        v.layer?.addSublayer(l)
    }
}
