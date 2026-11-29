import Foundation

/// Whether the conversation sticks to its newest content (T3's timeline follow): only the reader lets go of it.
///
/// - Following, every change that leaves the end out of view (a streamed line, a new row, a new turn, the keyboard
///   coming up) scrolls back to it.
/// - The reader scrolling up lets go; nothing else does. Content growing under a still finger, or a batch taller than
///   the screen, is not the reader moving away.
/// - Scrolling back down to the end (or the scroll-to-bottom button, or sending a message) takes hold again.
///
/// `distance` is how far the end of the content (past the bottom inset, i.e. above the composer) is below the visible
/// area: 0 at the end, negative while rubber-banding past it. `offset` is the content offset (grows downward).
public struct AgentScrollFollow: Equatable, Sendable {
    public enum Action: Equatable, Sendable { case none, scrollToEnd }

    public private(set) var following = true
    /// A finger is on the list, or it is coasting after one.
    public private(set) var userScrolling = false
    /// Within this of the end counts as at the end.
    public var nearEnd: Double = 24
    private var lastOffset: Double?
    /// When the last scrolls to the end were asked for (seconds), for the loop breaker.
    private var recentJumps: [Double] = []
    private var pausedUntil: Double = 0
    /// More scrolls to the end than this in a second, with no one touching the list, is a layout that never settles
    /// (lazy rows whose real heights keep moving the end): following pauses for `pause` instead of freezing the app.
    public var maxJumpsPerSecond = 12
    public var pause: Double = 1

    public init() {}

    /// The reader touched the list.
    public mutating func userBegan() {
        userScrolling = true
    }

    /// The list came to rest after the reader's scroll: following again when it ended at the end, and caught up if
    /// content arrived while the finger held it.
    public mutating func userEnded(distance: Double) -> Action {
        userScrolling = false
        // Only the very end takes hold here: a reader who moved a few lines up and let go stays there (being "near" the
        // end used to pull them back down).
        if distance <= 1 { following = true }
        return following && distance > 1 ? .scrollToEnd : .none
    }

    /// The scroll geometry changed (content, container, or offset).
    public mutating func geometry(offset: Double, distance: Double, now: Double = ProcessInfo.processInfo.systemUptime) -> Action {
        defer { lastOffset = offset }
        if userScrolling {
            // Moving up lets go, however little; moving down to (near) the end takes hold. Anything else (content growing
            // under a still finger) keeps the current mode.
            if let last = lastOffset, offset < last - 0.5 { following = false }
            else if distance <= nearEnd, lastOffset.map({ offset > $0 + 0.5 }) ?? true || distance <= 1 { following = true }
            return .none
        }
        if following { return distance > 1 ? jump(now) : .none }
        // Not the reader: content shrinking to the end, or a scroll we started, brings it back.
        if distance <= 1 { following = true }
        return .none
    }

    /// A scroll to the end the geometry asked for, unless they come so fast that the layout is chasing its own tail.
    private mutating func jump(_ now: Double) -> Action {
        if now < pausedUntil { return .none }
        recentJumps.removeAll { now - $0 > 1 }
        recentJumps.append(now)
        if recentJumps.count > maxJumpsPerSecond {
            recentJumps.removeAll()
            pausedUntil = now + pause
            return .none
        }
        return .scrollToEnd
    }

    /// The scroll-to-bottom button, or a message sent from here.
    public mutating func jumpToEnd() -> Action {
        following = true
        return .scrollToEnd
    }

    /// Reading back on purpose (a programmatic scroll up, as a test or a link to an older message).
    public mutating func release() {
        following = false
    }
}
