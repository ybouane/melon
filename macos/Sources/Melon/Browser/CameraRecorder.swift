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
    /// What the chooser shows for the microphone. Before one was ever picked: the default microphone if the camera is
    /// on (as the voice with the camera always was), none otherwise.
    static var effectiveMicId: String {
        if let micId { return micId == noMic ? noMic : (AVCaptureDevice(uniqueID: micId)?.uniqueID ?? noMic) }
        return enabled ? (AVCaptureDevice.default(for: .audio)?.uniqueID ?? noMic) : noMic
    }

    /// The cameras macOS offers (built-in, external, Continuity Camera, Desk View).
    static func cameras() -> [AVCaptureDevice] {
        var types: [AVCaptureDevice.DeviceType] = [.builtInWideAngleCamera]
        if #available(macOS 14.0, *) { types += [.external, .continuityCamera] } else { types.append(.externalUnknown) }
        // Last, so it is never picked by default.
        if #available(macOS 13.0, *) { types.append(.deskViewCamera) }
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
        let id = effectiveMicId
        return id == noMic ? nil : AVCaptureDevice(uniqueID: id) ?? AVCaptureDevice.default(for: .audio)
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
    /// `video: false` records the microphone alone: the file still carries a (black, tiny, slow) picture so the editor
    /// can open it like any camera clip, and the editor never shows it.
    func start(over window: NSWindow?, video: Bool = true) async -> Bool {
        await CameraPreview.shared.stopAndWait()   // the chooser's preview holds the camera
        guard session == nil else { return false }
        var camera: (device: AVCaptureDevice, input: AVCaptureDeviceInput)?
        if video {
            guard await Self.requestAccess(), let device = Self.chosenCamera(),
                  let input = try? AVCaptureDeviceInput(device: device) else { return false }
            camera = (device, input)
        }
        // The microphone goes into the camera's file (the editor mixes it into the export); without access, none.
        var mic = Self.chosenMicrophone()
        if mic != nil, !(await Self.requestMicAccess()) { mic = nil }
        if !video && mic == nil { return false }
        let s = AVCaptureSession()
        s.beginConfiguration()
        var hd = false
        var out: AVCaptureVideoDataOutput?
        if let camera {
            guard s.canAddInput(camera.input) else { return false }
            s.addInput(camera.input)
            // 1280×720 at 30 fps: the camera is a bubble in the corner, more is only work for the encoder.
            hd = s.canSetSessionPreset(.hd1280x720)
            s.sessionPreset = hd ? .hd1280x720 : .high
            let o = AVCaptureVideoDataOutput()
            // The camera's own 4:2:0 format, straight to the encoder (no conversion to BGRA and back).
            var settings: [String: Any] = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
            if hd { settings[kCVPixelBufferWidthKey as String] = 1280; settings[kCVPixelBufferHeightKey as String] = 720 }
            o.videoSettings = settings
            o.alwaysDiscardsLateVideoFrames = true
            guard s.canAddOutput(o) else { return false }
            s.addOutput(o)
            out = o
        }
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
        if let camera { Self.lockFrameRate(camera.device, fps: 30) }   // after the preset has chosen the format (a preset change resets the rate)
        guard camera != nil || audioOut != nil else { return false }

        let dims: CMVideoDimensions
        if let camera {
            let native = CMVideoFormatDescriptionGetDimensions(camera.device.activeFormat.formatDescription)
            dims = hd ? CMVideoDimensions(width: 1280, height: 720) : native
        } else {
            dims = CMVideoDimensions(width: 160, height: 90)
        }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("melon-camera-\(UUID().uuidString).mp4")
        guard let sink = try? CameraSink(url: file, width: Int(dims.width), height: Int(dims.height),
                                         clock: s.synchronizationClock, audio: audioOut != nil, blackPicture: camera == nil) else { return false }
        out?.setSampleBufferDelegate(sink, queue: queue)
        audioOut?.setSampleBufferDelegate(sink, queue: queue)
        self.session = s
        self.sink = sink
        self.url = file
        let session = s
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            queue.async { session.startRunning(); c.resume() }
        }
        if camera != nil { bubble.show(session: s, over: window) }
        NSLog("%@", "[Melon] camera: recording \(camera?.device.localizedName ?? "no camera"), microphone \(audioOut == nil ? "none" : mic?.localizedName ?? "?")")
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
    private var pictures = 0, sounds = 0
    private var lastPicture: CMTime?
    /// With no camera: the pictures are black ones made as the sound arrives (twice a second).
    private let blackPicture: Bool
    private var adaptor: AVAssetWriterInputPixelBufferAdaptor?
    private let size: (w: Int, h: Int)

    init(url: URL, width: Int, height: Int, clock: CMClock?, audio: Bool, blackPicture: Bool = false) throws {
        self.blackPicture = blackPicture
        size = (width & ~1, height & ~1)
        writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: width & ~1,
            AVVideoHeightKey: height & ~1,
            // A keyframe every half second and no reordering, as the screen's file: the editor lands on any moment at once.
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: 4_000_000,
                AVVideoMaxKeyFrameIntervalDurationKey: 0.5,
                AVVideoAllowFrameReorderingKey: false,
            ],
        ])
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else { throw ScreenRecorder.RecorderError.writerSetup }
        writer.add(input)
        if blackPicture {
            adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: width & ~1, kCVPixelBufferHeightKey as String: height & ~1])
        }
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
        // Some webcams stamp their first frames from zero instead of with the clock's time: the file would then start
        // days (the Mac's uptime) before its sound, and two frames with one stamp end the writer, losing the whole clip.
        let now = CMClockGetTime(clock ?? CMClockGetHostTimeClock())
        guard pts.isValid, abs(pts.seconds - now.seconds) < 60 else { return }
        if let fmt = CMSampleBufferGetFormatDescription(sampleBuffer), CMFormatDescriptionGetMediaType(fmt) == kCMMediaType_Audio {
            if blackPicture { appendBlack(at: pts) }
            // Sound from before the first picture is dropped (the file starts with the camera).
            guard let audioInput, let firstSource, CMTimeCompare(pts, firstSource) >= 0, audioInput.isReadyForMoreMediaData else { return }
            if audioInput.append(sampleBuffer) { sounds += 1 }
            return
        }
        // The writer takes frames in order only.
        if let lastPicture, CMTimeCompare(pts, lastPicture) <= 0 { return }
        lastPicture = pts
        if first == nil {
            writer.startSession(atSourceTime: pts)
            firstSource = pts
            // On the host clock, the one the screen capture stamps its frames with.
            first = clock.map { CMSyncConvertTime(pts, from: $0, to: CMClockGetHostTimeClock()) } ?? pts
        }
        if input.isReadyForMoreMediaData, input.append(sampleBuffer) { pictures += 1 }
    }

    /// A black picture at `pts`, when the last is half a second old (the first one starts the file).
    private func appendBlack(at pts: CMTime) {
        if let lastPicture, CMTimeGetSeconds(CMTimeSubtract(pts, lastPicture)) < 0.5 { return }
        guard let adaptor, input.isReadyForMoreMediaData else { return }
        var buffer: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, size.w, size.h, kCVPixelFormatType_32BGRA, nil, &buffer) == kCVReturnSuccess, let buffer else { return }
        CVPixelBufferLockBaseAddress(buffer, [])
        if let base = CVPixelBufferGetBaseAddress(buffer) {
            let bytes = CVPixelBufferGetBytesPerRow(buffer) * size.h
            memset(base, 0, bytes)
            for i in stride(from: 3, to: bytes, by: 4) { base.storeBytes(of: 255, toByteOffset: i, as: UInt8.self) }
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        if first == nil {
            writer.startSession(atSourceTime: pts)
            firstSource = pts
            first = clock.map { CMSyncConvertTime(pts, from: $0, to: CMClockGetHostTimeClock()) } ?? pts
        }
        if adaptor.append(buffer, withPresentationTime: pts) { pictures += 1; lastPicture = pts }
    }

    /// Finish the file (after the session stopped). The first frame's host time, or nil when there was none.
    func finish() async -> CMTime? {
        finished = true
        NSLog("%@", "[Melon] camera: \(pictures) frames, \(audioInput == nil ? "no microphone" : "\(sounds) pieces of sound")")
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

/// A live level for the microphone the recording chooser shows, so the user sees it hears them before recording.
/// Runs only while the chooser is open and a microphone is chosen (macOS shows its orange dot meanwhile).
@MainActor
final class MicMeter: NSObject, ObservableObject, AVCaptureAudioDataOutputSampleBufferDelegate {
    /// 0…1, smoothed (fast attack, slow release).
    @Published private(set) var level: Double = 0
    /// No sound at all for a few seconds since the meter started: the microphone is muted, wrong or blocked.
    @Published private(set) var silent = false
    @Published private(set) var denied = false
    private var session: AVCaptureSession?
    private let queue = DispatchQueue(label: "surf.melon.micmeter")
    private var startedAt = Date()
    private var heard = false

    func start() {
        stop()
        guard CameraRecorder.effectiveMicId != CameraRecorder.noMic else { return }
        Task { @MainActor in
            guard await CameraRecorder.requestMicAccess() else { denied = true; return }
            denied = false
            guard let device = CameraRecorder.chosenMicrophone(), let input = try? AVCaptureDeviceInput(device: device) else { return }
            let s = AVCaptureSession()
            let out = AVCaptureAudioDataOutput()
            out.setSampleBufferDelegate(self, queue: queue)
            guard s.canAddInput(input), s.canAddOutput(out) else { return }
            s.addInput(input)
            s.addOutput(out)
            session = s
            startedAt = Date()
            heard = false
            silent = false
            queue.async { s.startRunning() }
        }
    }

    func stop() {
        guard let s = session else { level = 0; silent = false; return }
        session = nil
        level = 0
        silent = false
        queue.async { s.stopRunning() }
    }

    nonisolated func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let block = CMSampleBufferGetDataBuffer(sampleBuffer),
              let fmt = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fmt)?.pointee else { return }
        var length = 0
        var ptr: UnsafeMutablePointer<Int8>?
        guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &ptr) == kCMBlockBufferNoErr,
              let ptr, length > 0 else { return }
        var peak: Float = 0
        if asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0, asbd.mBitsPerChannel == 32 {
            let n = length / 4
            ptr.withMemoryRebound(to: Float.self, capacity: n) { p in for i in 0..<n { peak = max(peak, abs(p[i])) } }
        } else if asbd.mBitsPerChannel == 16 {
            let n = length / 2
            ptr.withMemoryRebound(to: Int16.self, capacity: n) { p in for i in 0..<n { peak = max(peak, abs(Float(p[i])) / 32768) } }
        } else { return }
        // dB scale (-50…0) so quiet speech still moves the bar.
        let db = 20 * log10(max(peak, 0.00001))
        let v = Double(min(1, max(0, (db + 50) / 50)))
        Task { @MainActor [weak self] in self?.push(v) }
    }

    private func push(_ v: Double) {
        guard session != nil else { return }
        level = v > level ? v : max(v, level * 0.85)
        if v > 0.08 { heard = true; silent = false }
        else if !heard, Date().timeIntervalSince(startedAt) > 3.5 { silent = true }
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
