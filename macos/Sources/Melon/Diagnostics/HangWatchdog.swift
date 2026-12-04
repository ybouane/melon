import Darwin
import Foundation
import MachO

/// Notices when the main thread stops answering and records what it was doing, so a report of "Melon is lagging"
/// arrives with the code that held it up instead of a guess from log timing.
///
/// A background thread posts a ping to the main queue and waits. While the ping hasn't been answered for longer than
/// `threshold`, the main thread is briefly suspended, its stack read by walking the frame-pointer chain (arm64 always
/// keeps frame pointers), and resumed: no allocation, lock or Objective-C between suspend and resume, since the main
/// thread may hold the malloc lock. The return addresses are turned into image + offset frames afterwards, the same
/// shape the crash reports use, so the engine's frames symbolicate offline from the release's dSYM.
final class HangWatchdog: @unchecked Sendable {
    static let shared = HangWatchdog()

    struct Hang {
        var at: Date
        var seconds: Double
        var frames: [[String: Any]]
        var samples: Int
    }

    /// The main thread is "hung" once a ping waits longer than this.
    static let threshold: Double = 0.4
    /// Long enough to be worth an automatic report (when the person allowed those).
    static let reportable: Double = 2.0

    private var mainThread: thread_act_t = 0
    private var stackLow: UInt = 0, stackHigh: UInt = 0
    private var started = false
    private let maxFrames = 64
    private let buffer = UnsafeMutablePointer<UInt>.allocate(capacity: 64)
    private let lock = NSLock()
    private var recent: [Hang] = []
    /// Called on the main thread when a stall ends.
    var onHang: (@MainActor (Hang) -> Void)?

    /// The last hangs of this run, newest last.
    var hangs: [Hang] { lock.lock(); defer { lock.unlock() }; return recent }

    /// Call on the main thread.
    func start() {
        #if arch(arm64)
        guard Thread.isMainThread, !started else { return }
        started = true
        mainThread = mach_thread_self()
        let top = UInt(bitPattern: pthread_get_stackaddr_np(pthread_self()))
        stackHigh = top
        stackLow = top - UInt(pthread_get_stacksize_np(pthread_self()))
        let t = Thread { [self] in run() }
        t.name = "surf.melon.hang-watchdog"
        t.qualityOfService = .utility
        t.start()
        #endif
    }

    private func now() -> Double { Double(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1e9 }

    private func run() {
        while true {
            let sent = now()
            let answered = Atomic()
            DispatchQueue.main.async { answered.set(self.now()) }
            var samples: [[UInt]] = []
            var nextSample = sent + Self.threshold
            while answered.get() == nil {
                usleep(50_000)
                let t = now()
                // Up to 8 looks per stall, spread out: the stack that repeats is what held the thread.
                if t >= nextSample, samples.count < 8 {
                    if let s = sampleMain() { samples.append(s) }
                    nextSample = t + 0.5 * Double(samples.count)
                }
            }
            let seconds = (answered.get() ?? sent) - sent
            if seconds >= Self.threshold, !samples.isEmpty {
                let hang = Hang(at: Date(timeIntervalSinceNow: -seconds), seconds: seconds,
                                frames: Self.frames(Self.dominant(samples)), samples: samples.count)
                lock.lock(); recent.append(hang); if recent.count > 20 { recent.removeFirst() }; lock.unlock()
                DispatchQueue.main.async { MainActor.assumeIsolated { self.onHang?(hang) } }
            }
            usleep(200_000)
        }
    }

    /// The main thread's return addresses, innermost first.
    private func sampleMain() -> [UInt]? {
        #if arch(arm64)
        var count = 0
        var state = arm_thread_state64_t()
        var n = mach_msg_type_number_t(MemoryLayout<arm_thread_state64_t>.size / MemoryLayout<natural_t>.size)
        guard thread_suspend(mainThread) == KERN_SUCCESS else { return nil }
        // ── suspended: no allocation from here to thread_resume ──
        let ok = withUnsafeMutablePointer(to: &state) {
            $0.withMemoryRebound(to: natural_t.self, capacity: Int(n)) {
                thread_get_state(mainThread, ARM_THREAD_STATE64, $0, &n)
            }
        } == KERN_SUCCESS
        if ok {
            let strip: UInt = 0x0000_000F_FFFF_FFFF    // pointer-authentication bits
            buffer[0] = UInt(state.__pc) & strip; count = 1
            buffer[1] = UInt(state.__lr) & strip; count = 2
            var fp = UInt(state.__fp)
            while count < maxFrames, fp >= stackLow, fp + 16 <= stackHigh, fp & 7 == 0 {
                let frame = UnsafePointer<UInt>(bitPattern: fp)!
                let next = frame[0], ret = frame[1] & strip
                if ret == 0 { break }
                if count != 2 || ret != buffer[1] { buffer[count] = ret; count += 1 }
                if next <= fp { break }
                fp = next
            }
        }
        thread_resume(mainThread)
        // ── resumed ──
        return ok ? Array(UnsafeBufferPointer(start: buffer, count: count)) : nil
        #else
        return nil
        #endif
    }

    /// The sample whose outer frames (everything but the innermost few) repeat most often.
    private static func dominant(_ samples: [[UInt]]) -> [UInt] {
        var counts: [[UInt]: Int] = [:]
        for s in samples { counts[Array(s.dropFirst(min(3, s.count / 2))), default: 0] += 1 }
        let best = counts.max { $0.value < $1.value }?.key
        return samples.last { Array($0.dropFirst(min(3, $0.count / 2))) == best } ?? samples[0]
    }

    private static var uuids: [UInt: String] = [:]
    private static let uuidLock = NSLock()

    /// Image + offset frames, the crash reports' shape. Melon's own framework ships stripped: its frames carry no
    /// name, only uuid + offset for the dSYM.
    static func frames(_ addrs: [UInt]) -> [[String: Any]] {
        addrs.map { a -> [String: Any] in
            var info = Dl_info()
            guard dladdr(UnsafeRawPointer(bitPattern: a), &info) != 0, let base = info.dli_fbase else {
                return ["image": "???", "offset": String(format: "0x%llx", UInt64(a))]
            }
            let path = info.dli_fname.map { String(cString: $0) } ?? ""
            let file = (path as NSString).lastPathComponent
            let engine = file == "Melon" && path.contains(".framework/")
            var o: [String: Any] = ["image": engine ? "Melon.framework" : file,
                                    "offset": String(format: "0x%llx", UInt64(a - UInt(bitPattern: base)))]
            if let u = uuid(of: base) { o["uuid"] = u }
            if !engine, let s = info.dli_sname, let saddr = info.dli_saddr {
                o["symbol"] = "\(String(cString: s)) + \(a - UInt(bitPattern: saddr))"
            }
            return o
        }
    }

    private static func uuid(of base: UnsafeMutableRawPointer) -> String? {
        let key = UInt(bitPattern: base)
        uuidLock.lock(); defer { uuidLock.unlock() }
        if let u = uuids[key] { return u }
        let header = base.assumingMemoryBound(to: mach_header_64.self)
        guard header.pointee.magic == MH_MAGIC_64 else { return nil }
        var cmd = UnsafeRawPointer(base + MemoryLayout<mach_header_64>.size)
        for _ in 0..<header.pointee.ncmds {
            let lc = cmd.assumingMemoryBound(to: load_command.self).pointee
            if lc.cmd == LC_UUID {
                let u = cmd.assumingMemoryBound(to: uuid_command.self).pointee.uuid
                let s = UUID(uuid: u).uuidString.lowercased()
                uuids[key] = s
                return s
            }
            cmd += Int(lc.cmdsize)
        }
        return nil
    }

    /// A value one thread sets and another polls.
    private final class Atomic: @unchecked Sendable {
        private let l = NSLock()
        private var v: Double?
        func set(_ x: Double) { l.lock(); v = x; l.unlock() }
        func get() -> Double? { l.lock(); defer { l.unlock() }; return v }
    }
}
