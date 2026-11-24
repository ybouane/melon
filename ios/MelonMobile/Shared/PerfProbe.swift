import Foundation
import QuartzCore

/// `MELON_PERF=1` (debug builds): counts view body evaluations by name and watches the display link for hitches,
/// printing a line every few seconds (`simctl launch --stdout=…` collects it). `MELON_SCROLL_LOG=1` also prints the
/// conversation's follow decisions. Release builds compile it to nothing.
@MainActor
enum PerfProbe {
    #if DEBUG
    static let enabled = ProcessInfo.processInfo.environment["MELON_PERF"] == "1"
    static let scrollLog = ProcessInfo.processInfo.environment["MELON_SCROLL_LOG"] == "1"
    private static var counts: [String: Int] = [:]
    private static var link: CADisplayLink?
    private static var ticker: Ticker?
    private static var last: CFTimeInterval = 0
    private static var windowStart: CFTimeInterval = 0
    private static var frames = 0
    private static var hitches = 0
    private static var hitchMs: Double = 0
    private static var maxMs: Double = 0
    static let window: CFTimeInterval = Double(ProcessInfo.processInfo.environment["MELON_PERF_WINDOW"] ?? "") ?? 5

    private final class Ticker: NSObject {
        @objc func tick(_ l: CADisplayLink) { MainActor.assumeIsolated { PerfProbe.frame(l) } }
    }
    #endif

    /// Call from a view's body: `let _ = PerfProbe.body("Row")`.
    @inline(__always) static func body(_ name: StaticString) {
        #if DEBUG
        guard enabled else { return }
        counts["\(name)", default: 0] += 1
        start()
        #endif
    }

    static func count(_ name: StaticString, _ n: Int = 1) {
        #if DEBUG
        guard enabled else { return }
        counts["\(name)", default: 0] += n
        start()
        #endif
    }

    static func scroll(_ message: @autoclosure () -> String) {
        #if DEBUG
        guard scrollLog else { return }
        out("[scroll] \(String(format: "%.3f", CACurrentMediaTime())) \(message())")
        #endif
    }

    #if DEBUG
    /// Also written to `tmp/perf.log` in the app's container (`simctl get_app_container … data`).
    private static let file: FileHandle? = {
        let url = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("perf.log")
        FileManager.default.createFile(atPath: url.path, contents: nil)
        return try? FileHandle(forWritingTo: url)
    }()

    private static func out(_ line: String) {
        fputs(line + "\n", stdout); fflush(stdout)
        file?.write(Data((line + "\n").utf8))
    }

    private static func start() {
        guard link == nil else { return }
        let t = Ticker()
        ticker = t
        let l = CADisplayLink(target: t, selector: #selector(Ticker.tick(_:)))
        l.add(to: .main, forMode: .common)
        link = l
    }

    private static func frame(_ l: CADisplayLink) {
        let now = l.timestamp
        if last > 0 {
            let dt = now - last
            let target = l.targetTimestamp - l.timestamp > 0 ? l.targetTimestamp - l.timestamp : 1.0 / 60
            frames += 1
            let ms = dt * 1000
            maxMs = max(maxMs, ms)
            if dt > target * 1.5 { hitches += 1; hitchMs += (dt - target) * 1000 }
        } else {
            windowStart = now
        }
        last = now
        if now - windowStart >= window {
            let secs = now - windowStart
            let bodies = counts.sorted { $0.key < $1.key }.map { "\($0.key)=\(String(format: "%.1f", Double($0.value) / secs))/s" }.joined(separator: " ")
            out(String(format: "[perf] fps=%.1f hitches=%d hitch_ms_per_s=%.1f max_frame_ms=%.1f ", Double(frames) / secs, hitches, hitchMs / secs, maxMs) + bodies)
            counts = [:]; frames = 0; hitches = 0; hitchMs = 0; maxMs = 0; windowStart = now
        }
    }
    #endif
}
