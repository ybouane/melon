import AVFoundation
import CoreImage
import Metal
import Vision

/// The webcam clip with its background removed, for the recording editor's Cutout camera style.
///
/// Made after the recording stops, off the main thread: Vision's person segmentation on every frame, written as a
/// stacked-alpha file (the same layout the Glass window recordings use, which the editor already plays): the picture
/// premultiplied over black on top, the person's mask as grey below, twice as tall. The microphone track is copied as
/// it is, so the voice stays with the picture. Written to a temporary name and moved into place when complete, so a
/// reader never sees half a file.
@available(macOS 13.0, *)
enum CameraMatte {
    static func make(from src: URL, to dst: URL) async -> Bool {
        let tmp = dst.deletingLastPathComponent().appendingPathComponent(".\(dst.lastPathComponent).part.mp4")
        try? FileManager.default.removeItem(at: tmp)
        let ok = await Task.detached(priority: .utility) { () -> Bool in
            do { return try await write(src: src, to: tmp) } catch {
                NSLog("%@", "[Melon] camera cutout failed: \(error)")
                return false
            }
        }.value
        guard ok else {
            // An empty file says it didn't work: the editor stops waiting and offers the other styles.
            try? FileManager.default.removeItem(at: tmp)
            FileManager.default.createFile(atPath: dst.path, contents: Data())
            return false
        }
        do {
            try? FileManager.default.removeItem(at: dst)
            try FileManager.default.moveItem(at: tmp, to: dst)
            return true
        } catch {
            try? FileManager.default.removeItem(at: tmp)
            FileManager.default.createFile(atPath: dst.path, contents: Data())
            return false
        }
    }

    private enum MatteError: Error { case noVideo, reader, writer }

    private static func write(src: URL, to out: URL) async throws -> Bool {
        let asset = AVURLAsset(url: src)
        guard let vTrack = try await asset.loadTracks(withMediaType: .video).first else { throw MatteError.noVideo }
        let aTrack = try await asset.loadTracks(withMediaType: .audio).first
        let size = try await vTrack.load(.naturalSize)
        let w = Int(size.width) & ~1, h = Int(size.height) & ~1
        guard w > 0, h > 0 else { throw MatteError.noVideo }

        let reader = try AVAssetReader(asset: asset)
        let vOut = AVAssetReaderTrackOutput(track: vTrack, outputSettings: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        ])
        vOut.alwaysCopiesSampleData = false
        guard reader.canAdd(vOut) else { throw MatteError.reader }
        reader.add(vOut)
        var aOut: AVAssetReaderTrackOutput?
        if let aTrack {
            let o = AVAssetReaderTrackOutput(track: aTrack, outputSettings: nil)   // passthrough
            if reader.canAdd(o) { reader.add(o); aOut = o }
        }

        let writer = try AVAssetWriter(outputURL: out, fileType: .mp4)
        let vIn = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: w,
            AVVideoHeightKey: h * 2,
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: 10_000_000,
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                AVVideoAllowFrameReorderingKey: false,
            ] as [String: Any],
            // Untagged values pass through unchanged: the mask's grey must stay the exact alpha.
            AVVideoColorPropertiesKey: [
                AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
                AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
                AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
            ],
        ])
        vIn.expectsMediaDataInRealTime = false
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: vIn, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: w,
            kCVPixelBufferHeightKey as String: h * 2,
            kCVPixelBufferMetalCompatibilityKey as String: true,
        ])
        guard writer.canAdd(vIn) else { throw MatteError.writer }
        writer.add(vIn)
        var aIn: AVAssetWriterInput?
        if let aOut, let fmt = try await aTrack?.load(.formatDescriptions).first {
            let i = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: fmt)
            i.expectsMediaDataInRealTime = false
            if writer.canAdd(i) { writer.add(i); aIn = i }
        }

        guard reader.startReading(), writer.startWriting() else { throw MatteError.reader }
        writer.startSession(atSourceTime: .zero)

        let painter = Painter(width: w, height: h)
        let group = DispatchGroup()
        group.enter()
        let vq = DispatchQueue(label: "surf.melon.cutout.video", qos: .utility)
        vIn.requestMediaDataWhenReady(on: vq) {
            while vIn.isReadyForMoreMediaData {
                guard let sample = vOut.copyNextSampleBuffer() else { vIn.markAsFinished(); group.leave(); return }
                guard let frame = CMSampleBufferGetImageBuffer(sample), let pool = adaptor.pixelBufferPool else { continue }
                var outBuf: CVPixelBuffer?
                CVPixelBufferPoolCreatePixelBuffer(nil, pool, &outBuf)
                guard let outBuf else { continue }
                painter.paint(frame, into: outBuf)
                if !adaptor.append(outBuf, withPresentationTime: CMSampleBufferGetPresentationTimeStamp(sample)) {
                    vIn.markAsFinished(); group.leave(); return
                }
            }
        }
        if let aOut, let aIn {
            group.enter()
            let aq = DispatchQueue(label: "surf.melon.cutout.audio", qos: .utility)
            aIn.requestMediaDataWhenReady(on: aq) {
                while aIn.isReadyForMoreMediaData {
                    guard let s = aOut.copyNextSampleBuffer(), aIn.append(s) else { aIn.markAsFinished(); group.leave(); return }
                }
            }
        }
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in group.notify(queue: .global()) { c.resume() } }
        if reader.status == .failed { writer.cancelWriting(); throw reader.error ?? MatteError.reader }
        await writer.finishWriting()
        return writer.status == .completed
    }

    /// One frame: the person's mask (Vision, smoothed across frames), sharpened up to the picture's size along its own
    /// edges, then the stacked frame. Confined to the video queue.
    private final class Painter: @unchecked Sendable {
        private let w: Int, h: Int
        private let request: VNGeneratePersonSegmentationRequest = {
            let r = VNGeneratePersonSegmentationRequest()
            r.qualityLevel = .balanced
            r.outputPixelFormat = kCVPixelFormatType_OneComponent8
            return r
        }()
        private let sequence = VNSequenceRequestHandler()
        private let ci: CIContext = {
            let opts: [CIContextOption: Any] = [.workingColorSpace: NSNull(), .outputColorSpace: NSNull(), .cacheIntermediates: false]
            if let d = MTLCreateSystemDefaultDevice() { return CIContext(mtlDevice: d, options: opts) }
            return CIContext(options: opts)
        }()
        private let black: CIImage

        init(width: Int, height: Int) {
            w = width; h = height
            black = CIImage(color: .black).cropped(to: CGRect(x: 0, y: 0, width: width, height: height))
        }

        func paint(_ frame: CVPixelBuffer, into out: CVPixelBuffer) {
            let picture = CIImage(cvPixelBuffer: frame)
            let full = CGRect(x: 0, y: 0, width: w, height: h)
            var mask = CIImage(color: .black).cropped(to: full)
            if (try? sequence.perform([request], on: frame)) != nil, let m = request.results?.first?.pixelBuffer {
                let small = CIImage(cvPixelBuffer: m)
                // The mask is one channel (red): spread it to grey, then upsample it along the picture's own edges.
                let grey = small.applyingFilter("CIColorMatrix", parameters: [
                    "inputRVector": CIVector(x: 1, y: 0, z: 0, w: 0),
                    "inputGVector": CIVector(x: 1, y: 0, z: 0, w: 0),
                    "inputBVector": CIVector(x: 1, y: 0, z: 0, w: 0),
                    "inputAVector": CIVector(x: 0, y: 0, z: 0, w: 0),
                    "inputBiasVector": CIVector(x: 0, y: 0, z: 0, w: 1),
                ])
                let up = picture.applyingFilter("CIEdgePreserveUpsampleFilter", parameters: [
                    "inputSmallImage": grey, "inputSpatialSigma": 3, "inputLumaSigma": 0.15,
                ])
                mask = up.cropped(to: full)
            }
            let cut = picture.applyingFilter("CIBlendWithMask", parameters: [
                kCIInputBackgroundImageKey: black, kCIInputMaskImageKey: mask,
            ]).cropped(to: full)
            // Core Image's origin is the bottom left: the picture goes in the top half (y ≥ h), the mask below it.
            let stacked = cut.transformed(by: CGAffineTransform(translationX: 0, y: CGFloat(h))).composited(over: mask)
            ci.render(stacked, to: out, bounds: CGRect(x: 0, y: 0, width: w, height: h * 2), colorSpace: nil)
        }
    }
}
