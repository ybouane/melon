import AppKit
import AVFoundation
import ScreenCaptureKit
import Combine
import CoreImage
import Metal
import VideoToolbox

/// Native, hardware-accelerated screen recording built on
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
    /// Why the last recording couldn't be saved (the writer's error), for the message shown on stop.
    private(set) var lastError: String?
    /// The last recording's first frame, on the host clock (to line the camera up with it).
    private(set) var screenStart: CMTime?
    /// A window recording's corner radius in the video's pixels (0: square), for the editor to round its corners.
    private(set) var cornerRadiusPx = 0

    enum Scope { case tab, window, display }

    /// "Record system audio" in the chooser: the sound the computer plays goes into the recording too (ScreenCaptureKit's
    /// audio, on the screen's own clock, so it stays in step with the picture; the camera's microphone is its own clip).
    static var recordsSystemAudio: Bool {
        get { UserDefaults.standard.bool(forKey: "melon.record.systemAudio") }
        set { UserDefaults.standard.set(newValue, forKey: "melon.record.systemAudio") }
    }
    /// Whether the last recording carries system audio.
    private(set) var hasSystemAudio = false

    private var stream: SCStream?
    /// The sound comes from a second stream of the display, writing audio alone, never from the picture's own stream: a
    /// window's stream doesn't carry the sound of pages (they play from helper processes), and a full-screen stream that
    /// leaves a window of Melon's out of the picture (the stop HUD) leaves all of Melon's sound out with it.
    private var audioStream: SCStream?
    /// A tab or window recording takes the sound of Melon, not of the other applications; a full-screen one takes all of it.
    private var appAudio = false
    private var output: StreamOutput?
    private var sink: RecordingSink?
    private var outputURL: URL?
    /// When the recording started (the HUD counts from it; nothing is published while recording, so no view redraws
    /// on a timer).
    private(set) var startDate: Date?
    private let sampleQueue = DispatchQueue(label: "surf.melon.screenrecorder.samples")
    private let audioQueue = DispatchQueue(label: "surf.melon.screenrecorder.audio")
    /// Strong-held: SCStreamConfiguration.backgroundColor is `unowned(unsafe)`, so the CGColor must be
    /// retained for the stream's lifetime or it dangles.
    private let captureBackground = CGColor(srgbRed: 0x10 / 255, green: 0x10 / 255, blue: 0x12 / 255, alpha: 1)
    private let clearBackground = CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0)

    var formattedElapsed: String {
        let s = Int(startDate.map { Date().timeIntervalSince($0) } ?? 0)
        return String(format: "%d:%02d", s / 60, s % 60)
    }

    // MARK: - Start

    /// Frames a second to record.
    static let fps = 30

    /// The last recording's frame rate.
    private(set) var recordedFps = 30
    /// Whether the last recording is a Glass window with real transparency, stacked: each frame is W×2H, the color
    /// (premultiplied) on top and the alpha as grey below.
    private(set) var alphaStacked = false
    /// For a stacked-alpha recording: the glass's tint, sRGB `RRGGBBAA` (its alpha is how strongly it covers what's
    /// behind), for the editor to lay under the window.
    private(set) var tintHex: String?
    /// While a Glass window records with transparency: its glass, moved into a window behind it.
    private var backdrop: GlassRecordingBackdrop?

    /// Begin recording. `window` is the on-screen NSWindow to capture; `contentRect` (in that window's
    /// coordinates, top-left origin) crops to the web-content area when scope == .tab.
    func start(scope: Scope, window: NSWindow?, contentRect: CGRect?, excludingWindowNumber: Int? = nil) async throws {
        guard !isRecording else { return }
        // The stop HUD goes up first so every capture below can leave it out.
        RecordingHUD.shared.show()
        do { try await startCapture(scope: scope, window: window, contentRect: contentRect, excludingWindowNumber: excludingWindowNumber) }
        catch { RecordingHUD.shared.hide(); throw error }
    }

    private func startCapture(scope: Scope, window: NSWindow?, contentRect: CGRect?, excludingWindowNumber: Int?) async throws {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)

        let filter: SCContentFilter
        var captureSize: CGSize
        var crop: CGRect?
        let scale = window?.backingScaleFactor ?? (NSScreen.main?.backingScaleFactor ?? 2)
        let fps = Self.fps
        recordedFps = fps
        alphaStacked = false
        tintHex = nil

        cornerRadiusPx = 0
        if scope == .window, #available(macOS 14.0, *), let win = window,
           let bg = (win.windowController as? MainWindowController)?.chromeBackground, let tint = bg.translucentTint,
           let scWindow = content.windows.first(where: { $0.windowID == CGWindowID(win.windowNumber) }) {
            try await startGlass(window: win, scWindow: scWindow, background: bg, tint: tint, fps: fps)
            return
        }
        if scope == .window, #available(macOS 14.0, *), let win = window,
           let onScreen = try? await OnScreenWindowCapture.onScreenFilter(for: win) {
            // The window as it looks on screen, cropped to it; the editor rounds the corners.
            filter = onScreen.filter
            captureSize = onScreen.rect.size
            crop = onScreen.rect
            cornerRadiusPx = Int(await OnScreenWindowCapture.cornerRadius(of: win) * scale)
        } else {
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
            // The camera bubble floats over the screen while recording (the editor draws the camera itself), and the stop HUD.
            let skip = Set([excludingWindowNumber, RecordingHUD.shared.windowNumber].compactMap { $0 }.map { CGWindowID($0) })
            let excluded = content.windows.filter { skip.contains($0.windowID) }
            filter = SCContentFilter(display: scDisplay, excludingWindows: excluded)
            captureSize = CGSize(width: scDisplay.width, height: scDisplay.height)
        }
        }

        let config = Self.baseConfig(fps: fps)
        // The fast path: the encoder's own 4:2:0 video-range format straight from the capture (no per-frame conversion),
        // tagged BT.709 like the file.
        config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        config.colorMatrix = CGDisplayStream.yCbCrMatrix_ITU_R_709_2
        config.colorSpaceName = CGColorSpace.sRGB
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
        // A full-screen recording stops at 3840 px on its long side (a 5K or 6K display): ScreenCaptureKit scales.
        if scope == .display {
            let cap = min(1, 3840 / max(pixelSize.width, pixelSize.height, 1))
            pixelSize = CGSize(width: pixelSize.width * cap, height: pixelSize.height * cap)
        }
        // Encoders want even dimensions.
        let w = Int(pixelSize.width.rounded(.down)) & ~1
        let h = Int(pixelSize.height.rounded(.down)) & ~1
        config.width = max(w, 2)
        config.height = max(h, 2)

        let url = Self.makeOutputURL()
        let sink = try RecordingSink(url: url, width: config.width, height: config.height, fps: fps, layout: .plain,
                                     audio: config.capturesAudio)
        appAudio = scope != .display
        try await run(filter: filter, config: config, sink: sink, url: url)
    }

    /// A Glass window with real transparency: its glass goes into a backdrop window behind it, and the window alone is
    /// captured with alpha and written stacked (color over alpha).
    @available(macOS 14.0, *)
    private func startGlass(window win: NSWindow, scWindow: SCWindow, background bg: ChromeBackgroundView, tint: NSColor,
                            fps: Int) async throws {
        let scale = win.backingScaleFactor
        let radius = await OnScreenWindowCapture.cornerRadius(of: win)
        guard let backdrop = GlassRecordingBackdrop(window: win, background: bg, radius: radius) else {
            throw RecorderError.windowNotFound
        }
        // H.264 stops at 4096 a side, and the stacked frame is twice the window's height: scale down to fit.
        let full = CGSize(width: scWindow.frame.width * scale, height: scWindow.frame.height * scale)
        let fit = min(1, 4096 / max(full.width, 1), 2048 / max(full.height, 1))
        let w = max(2, Int((full.width * fit).rounded(.down)) & ~1)
        let h = max(2, Int((full.height * fit).rounded(.down)) & ~1)

        let config = Self.baseConfig(fps: fps)
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.colorSpaceName = CGColorSpace.sRGB
        config.backgroundColor = clearBackground
        config.ignoreShadowsSingleWindow = true
        config.width = w
        config.height = h

        let url = Self.makeOutputURL()
        let sink = try RecordingSink(url: url, width: w, height: h, fps: fps, layout: .stackedAlpha, audio: config.capturesAudio)
        await backdrop.engage()
        self.backdrop = backdrop
        appAudio = true
        do {
            try await run(filter: SCContentFilter(desktopIndependentWindow: scWindow), config: config, sink: sink, url: url)
        } catch {
            backdrop.restore()
            self.backdrop = nil
            throw error
        }
        cornerRadiusPx = Int((radius * scale * fit).rounded())
        alphaStacked = true
        tintHex = Self.hex(tint)
        NSLog("%@", "[Melon] recorder: glass window \(w)x\(h) (stacked \(w)x\(2 * h)) radius=\(cornerRadiusPx) tint=\(tintHex ?? "-")")
    }

    /// What every recording shares: the frame rate, a shallow queue, the cursor.
    private static func baseConfig(fps: Int) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.showsCursor = true
        // A ring where the mouse is clicked (macOS 15's own highlight), as the pointer is drawn.
        if #available(macOS 15.0, *) { config.showMouseClicks = true }
        if recordsSystemAudio {
            // Stereo 48 kHz. Melon's own sound is in it (a video playing in the recorded tab is what is wanted).
            config.capturesAudio = true
            config.sampleRate = 48_000
            config.channelCount = 2
            config.excludesCurrentProcessAudio = false
        }
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        config.queueDepth = 3
        return config
    }

    /// Start the stream into `sink`, then the HUD.
    private func run(filter: SCContentFilter, config: SCStreamConfiguration, sink: RecordingSink, url: URL) async throws {
        let out = StreamOutput(sink: sink)
        let wantsAudio = config.capturesAudio
        // The picture's stream carries no sound (see `audioStream`).
        config.capturesAudio = false
        let stream = SCStream(filter: filter, configuration: config, delegate: out)
        try stream.addStreamOutput(out, type: .screen, sampleHandlerQueue: sampleQueue)
        hasSystemAudio = wantsAudio

        self.sink = sink
        self.output = out
        self.stream = stream
        self.outputURL = url

        do {
            // The sound's stream takes a second or two to come up: first, so it is there when the picture starts (what it
            // hears before the first frame is dropped).
            if wantsAudio { await startAudio(out) }
            try await stream.startCapture()
        } catch {
            if let a = audioStream { try? await a.stopCapture(); audioStream = nil }
            self.sink = nil; self.output = nil; self.stream = nil; self.outputURL = nil
            _ = await sink.finish()
            try? FileManager.default.removeItem(at: url)
            throw error
        }

        isRecording = true
        startDate = Date()
        RecordingHUD.shared.show()
    }

    /// The audio-only stream. For a tab or window: the display's sound without the other applications' (Melon's pages play
    /// from helper processes that ScreenCaptureKit does not list as applications, so "Melon only" can't be asked for;
    /// everything listed that is not Melon is left out instead). For the full screen: all of it. Without it (no
    /// permission…) the recording goes on without sound.
    private func startAudio(_ out: StreamOutput) async {
        do {
            let all = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            let others = appAudio ? all.applications.filter { !$0.bundleIdentifier.hasPrefix("surf.melon.browser") } : []
            guard let display = all.displays.first else { hasSystemAudio = false; return }
            let config = SCStreamConfiguration()
            config.capturesAudio = true
            config.sampleRate = 48_000
            config.channelCount = 2
            config.excludesCurrentProcessAudio = false
            // The picture is not used: the smallest, slowest one.
            config.width = 2; config.height = 2
            config.minimumFrameInterval = CMTime(value: 1, timescale: 2)
            let s = SCStream(filter: SCContentFilter(display: display, excludingApplications: others, exceptingWindows: []),
                             configuration: config, delegate: nil)
            try s.addStreamOutput(out, type: .audio, sampleHandlerQueue: audioQueue)
            try await s.startCapture()
            audioStream = s
        } catch {
            NSLog("%@", "[Melon] recorder: no system audio: \(error.localizedDescription)")
            hasSystemAudio = false
        }
    }

    /// `RRGGBBAA` of a color in sRGB.
    private static func hex(_ c: NSColor) -> String {
        let s = c.usingColorSpace(.sRGB) ?? c
        let v = [s.redComponent, s.greenComponent, s.blueComponent, s.alphaComponent]
            .map { Int((min(max($0, 0), 1) * 255).rounded()) }
        return v.map { String(format: "%02X", $0) }.joined()
    }

    // MARK: - Stop

    /// Stop recording and finalize the file. Returns the saved .mp4 URL (nil on failure).
    @discardableResult
    func stop() async -> URL? {
        guard isRecording else { NSLog("[Melon] recorder.stop: not recording"); return nil }
        isRecording = false
        startDate = nil
        RecordingHUD.shared.hide()

        if let audioStream { try? await audioStream.stopCapture() }
        audioStream = nil
        if let stream { try? await stream.stopCapture() }
        backdrop?.restore()
        backdrop = nil
        let ok = await sink?.finish() ?? false
        lastError = ok ? nil : (sink?.failure ?? t("the video file couldn't be finished"))
        screenStart = sink?.firstTime
        if let sink {
            NSLog("%@", "[Melon] recorder: \(sink.frames) frames, \(sink.dropped) dropped (\(sink.incomplete) incomplete)")
        }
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
            switch type {
            case .screen: sink.append(sampleBuffer)
            case .audio: sink.appendAudio(sampleBuffer)
            default: break
            }
        }
        func stream(_ stream: SCStream, didStopWithError error: Error) {
            // macOS ended the capture (the window left the screen, permission was revoked…): keep what was recorded
            // and open it, the same as pressing Stop. It used to finalize the file without a word.
            NSLog("%@", "[Melon] recorder: capture stopped by the system: \(error.localizedDescription)")
            Task { @MainActor in await RecordingController.shared.stopAndSave() }
        }
    }
}

/// The AVAssetWriter half of the recorder, fully self-contained and confined to ScreenCaptureKit's
/// serial sample-handler queue (so its mutable state needs no extra locking). `@unchecked Sendable`
/// because SCStream guarantees serialized delivery and we only finalize after stopCapture() returns.
///
/// `.plain` takes the capture's 4:2:0 buffers as they are. `.stackedAlpha` takes BGRA with alpha and writes frames
/// twice as tall: the color (premultiplied, over black) on top, the alpha as grey below, packed on the GPU.
@available(macOS 13.0, *)
final class RecordingSink: @unchecked Sendable {
    enum Layout { case plain, stackedAlpha }

    private let writer: AVAssetWriter
    private let input: AVAssetWriterInput
    private let adaptor: AVAssetWriterInputPixelBufferAdaptor
    private let layout: Layout
    private let width: Int, height: Int
    private var sessionStarted = false
    /// The first frame's time (host clock).
    private(set) var firstTime: CMTime?
    /// Frames written; frames lost because the encoder wasn't ready; frames ScreenCaptureKit sent without a new
    /// picture (idle, blank, suspended…).
    private(set) var frames = 0, dropped = 0, incomplete = 0
    private lazy var ciContext: CIContext = {
        let opts: [CIContextOption: Any] = [.workingColorSpace: NSNull(), .outputColorSpace: NSNull(), .cacheIntermediates: false]
        if let device = MTLCreateSystemDefaultDevice() { return CIContext(mtlDevice: device, options: opts) }
        return CIContext(options: opts)
    }()

    /// System audio (AAC), when recorded: written on the screen's clock; frames before the first picture are left out.
    private let audioInput: AVAssetWriterInput?
    private let audioLock = NSLock()
    private var audioFrames = 0

    init(url: URL, width: Int, height: Int, fps: Int, layout: Layout, audio: Bool = false) throws {
        self.layout = layout
        self.width = width
        self.height = height
        let outH = layout == .stackedAlpha ? height * 2 : height
        writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let hevc = max(width, outH) > 4096
        // Screen content compresses well: about 2.5 bits a pixel a second (≈14 Mbit/s for a Retina laptop
        // screen), at most 24 Mbit/s (32 at 60 fps).
        let rate = width * outH * 5 / 2 * (fps == 60 ? 3 : 2) / 2
        var compression: [String: Any] = [
            AVVideoAverageBitRateKey: min(fps == 60 ? 32_000_000 : 24_000_000, max(2_000_000, rate)),
            // A keyframe every half second: scrubbing in the editor lands quickly anywhere.
            AVVideoMaxKeyFrameIntervalKey: max(1, fps / 2),
            AVVideoMaxKeyFrameIntervalDurationKey: 0.5,
            AVVideoExpectedSourceFrameRateKey: fps,
            // Real time, no B-frames, speed first: the encoder keeps up instead of queueing frames.
            AVVideoAllowFrameReorderingKey: false,
            kVTCompressionPropertyKey_RealTime as String: true,
            kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality as String: true,
        ]
        if !hevc { compression[AVVideoProfileLevelKey] = AVVideoProfileLevelH264HighAutoLevel }
        let settings: [String: Any] = [
            // H.264 stops at 4096 px a side: a bigger capture (a large window at 2x) is HEVC.
            AVVideoCodecKey: hevc ? AVVideoCodecType.hevc : AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: outH,
            AVVideoCompressionPropertiesKey: compression,
            AVVideoColorPropertiesKey: [
                AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
                AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
                AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
            ],
        ]
        input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else { throw ScreenRecorder.RecorderError.writerSetup }
        writer.add(input)
        if audio {
            let a = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 2, AVEncoderBitRateKey: 192_000,
            ])
            a.expectsMediaDataInRealTime = true
            if writer.canAdd(a) { writer.add(a); audioInput = a } else { audioInput = nil }
        } else {
            audioInput = nil
        }
        let format = layout == .stackedAlpha ? kCVPixelFormatType_32BGRA : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: input,
            sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: format,
                kCVPixelBufferWidthKey as String: width,
                kCVPixelBufferHeightKey as String: outH,
                kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
                kCVPixelBufferMetalCompatibilityKey as String: true,
            ])
        writer.startWriting()
    }

    /// Append one completed frame. Called only on the SCStream sample queue.
    func append(_ sampleBuffer: CMSampleBuffer) {
        guard CMSampleBufferDataIsReady(sampleBuffer),
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              let statusRaw = attachments.first?[.status] as? Int,
              let status = SCFrameStatus(rawValue: statusRaw) else { return }
        guard status == .complete else { incomplete += 1; return }
        guard writer.status == .writing, let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if !sessionStarted {
            audioLock.lock()
            writer.startSession(atSourceTime: pts)
            sessionStarted = true
            firstTime = pts   // ScreenCaptureKit stamps frames on the host clock
            audioLock.unlock()
        }
        guard input.isReadyForMoreMediaData else { dropped += 1; return }
        switch layout {
        case .plain:
            if adaptor.append(pb, withPresentationTime: pts) { frames += 1 } else { dropped += 1 }
        case .stackedAlpha:
            guard let pool = adaptor.pixelBufferPool else { dropped += 1; return }
            var out: CVPixelBuffer?
            guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &out) == kCVReturnSuccess, let out, stack(pb, into: out) else {
                dropped += 1; return
            }
            if adaptor.append(out, withPresentationTime: pts) { frames += 1 } else { dropped += 1 }
        }
    }

    /// Append a piece of the system's sound. Called on the audio queue; the picture's first frame sets the file's start.
    func appendAudio(_ sampleBuffer: CMSampleBuffer) {
        guard let audioInput, CMSampleBufferDataIsReady(sampleBuffer), CMSampleBufferGetNumSamples(sampleBuffer) > 0 else { return }
        audioLock.lock(); defer { audioLock.unlock() }
        guard writer.status == .writing, sessionStarted, let first = firstTime else { return }
        guard CMTimeCompare(CMSampleBufferGetPresentationTimeStamp(sampleBuffer), first) >= 0,
              audioInput.isReadyForMoreMediaData else { return }
        if audioInput.append(sampleBuffer) { audioFrames += 1 }
    }

    /// Pack `src` (BGRA, premultiplied alpha) into `dst` (W×2H): color over black on top, alpha as grey below. No color
    /// management anywhere, so the alpha lands in the grey exactly.
    private func stack(_ src: CVPixelBuffer, into dst: CVPixelBuffer) -> Bool {
        var image = CIImage(cvPixelBuffer: src, options: [.colorSpace: NSNull()])
        // A buffer of another size (never expected: the stream scales to the configured size) is fitted.
        if Int(image.extent.width) != width || Int(image.extent.height) != height {
            image = image.transformed(by: CGAffineTransform(scaleX: CGFloat(width) / image.extent.width,
                                                            y: CGFloat(height) / image.extent.height))
        }
        let frame = CGRect(x: 0, y: 0, width: width, height: height)
        let black = CIImage(color: CIColor(red: 0, green: 0, blue: 0, alpha: 1)).cropped(to: frame)
        // Core Image's origin is bottom-left: the top half of the frame is y ≥ H.
        let color = image.composited(over: black).transformed(by: CGAffineTransform(translationX: 0, y: CGFloat(height)))
        let a = CIVector(x: 0, y: 0, z: 0, w: 1)
        let matte = image.applyingFilter("CIColorMatrix", parameters: [
            "inputRVector": a, "inputGVector": a, "inputBVector": a,
            "inputAVector": CIVector(x: 0, y: 0, z: 0, w: 0), "inputBiasVector": CIVector(x: 0, y: 0, z: 0, w: 1),
        ]).cropped(to: frame)
        let stacked = color.composited(over: matte)
        let target = CIRenderDestination(pixelBuffer: dst)
        target.colorSpace = nil
        target.alphaMode = .none
        do {
            try ciContext.startTask(toRender: stacked, from: CGRect(x: 0, y: 0, width: width, height: height * 2),
                                    to: target, at: .zero).waitUntilCompleted()
        } catch {
            return false
        }
        // Tagged like the file, so the encoder converts to YUV without touching the values.
        CVBufferSetAttachment(dst, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2, .shouldPropagate)
        CVBufferSetAttachment(dst, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2, .shouldPropagate)
        CVBufferSetAttachment(dst, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2, .shouldPropagate)
        return true
    }

    /// Finalize the file. Safe to call after stopCapture() — no more frames will arrive.
    func finish() async -> Bool {
        guard writer.status == .writing else { return writer.status == .completed }
        guard sessionStarted else {
            // Not one frame arrived: there's nothing to write (an empty session can't be finished).
            writer.cancelWriting()
            failure = t("no frames were captured")
            return false
        }
        input.markAsFinished()
        audioLock.lock(); audioInput?.markAsFinished(); audioLock.unlock()
        await writer.finishWriting()
        if writer.status != .completed { failure = writer.error?.localizedDescription ?? t("the encoder stopped") }
        return writer.status == .completed
    }

    /// Why the file couldn't be written, when it couldn't.
    private(set) var failure: String?
}
