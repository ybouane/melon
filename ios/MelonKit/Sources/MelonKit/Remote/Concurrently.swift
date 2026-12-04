import Foundation
import Synchronization

/// Runs work concurrently and hands back each result as it finishes, without a task group.
///
/// The reconnect path (racing routes, probing them, reconnecting every server) used task groups, and an interface
/// switch (LTE → Wi-Fi) crashed the app inside the Swift runtime: every socket fails in the same instant, so several
/// children complete at once while their group is being torn down, and one of them reported to a group that was already
/// gone (`TaskGroup::offer` / `__cxa_pure_virtual` under `completeFuture`). Here each piece of work is a plain task that
/// yields one value into a stream; nothing it does touches the caller's frame after the caller has moved on.
final class Concurrently<Value: Sendable>: Sendable {
    private let stream: AsyncStream<Value>
    private let input: AsyncStream<Value>.Continuation
    private let tasks = Mutex<[Task<Void, Never>]>([])
    private let cancelled = Mutex(false)
    private let pendingCount = Mutex(0)

    init() {
        (stream, input) = AsyncStream<Value>.makeStream()
    }

    /// Start one piece of work; its value arrives in `next()`. Work added after `cancelAll()` starts cancelled.
    func add(_ work: @escaping @Sendable () async -> Value) {
        pendingCount.withLock { $0 += 1 }
        let input = self.input
        let t = Task { _ = input.yield(await work()) }
        let stop = cancelled.withLock { c in c }
        tasks.withLock { $0.append(t) }
        if stop { t.cancel() }
    }

    /// How many values are still to come.
    var pending: Int { pendingCount.withLock { $0 } }

    /// The next finished value, or nil once every piece of work has answered.
    func next() async -> Value? {
        guard pending > 0 else { return nil }
        var it = stream.makeAsyncIterator()
        guard let v = await it.next() else { return nil }
        pendingCount.withLock { $0 -= 1 }
        return v
    }

    func cancelAll() {
        cancelled.withLock { $0 = true }
        for t in tasks.withLock({ $0 }) { t.cancel() }
    }

    deinit {
        for t in tasks.withLock({ $0 }) { t.cancel() }
        input.finish()
    }
}

extension Concurrently {
    /// Every value, in the order they finished; cancelling the caller cancels the work.
    func all() async -> [Value] {
        await withTaskCancellationHandler {
            var out: [Value] = []
            while let v = await next() { out.append(v) }
            return out
        } onCancel: {
            cancelAll()
        }
    }
}
