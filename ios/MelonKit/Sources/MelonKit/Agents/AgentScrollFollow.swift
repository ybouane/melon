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

    public init() {}

    /// The reader touched the list.
    public mutating func userBegan() {
        userScrolling = true
    }

    /// The list came to rest after the reader's scroll: following again when it ended at the end, and caught up if
    /// content arrived while the finger held it.
    public mutating func userEnded(distance: Double) -> Action {
        userScrolling = false
        if distance <= nearEnd { following = true }
        return following && distance > 1 ? .scrollToEnd : .none
    }

    /// The scroll geometry changed (content, container, or offset).
    public mutating func geometry(offset: Double, distance: Double) -> Action {
        defer { lastOffset = offset }
        if userScrolling {
            // Moving up lets go; reaching the end takes hold. Anything else (content growing under a still finger) keeps
            // the current mode.
            if distance <= nearEnd { following = true }
            else if let last = lastOffset, offset < last - 0.5 { following = false }
            return .none
        }
        if following { return distance > 1 ? .scrollToEnd : .none }
        // Not the reader: content shrinking to the end, or a scroll we started, brings it back.
        if distance <= 1 { following = true }
        return .none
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
