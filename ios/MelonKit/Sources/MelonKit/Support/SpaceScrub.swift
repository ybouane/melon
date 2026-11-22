import Foundation

/// Sliding a finger sideways along the drawer's Space selector: every `step` points of travel moves one Space, the same
/// wherever the slide started (on any Space's button, or between them) and however wide the buttons are. Right goes to
/// the next Space, left to the previous one, as the selected chip follows the finger; the ends hold.
public struct SpaceScrub: Equatable, Sendable {
    /// Points of horizontal travel per Space.
    public static let step: Double = 44
    /// A slide starts once it moved this far, more sideways than up or down (a tap or a vertical scroll stays one).
    public static let startDistance: Double = 8
    public static let horizontalBias: Double = 1.2

    /// The Space index the slide started on, and how many there are.
    public let start: Int
    public let count: Int

    public init(start: Int, count: Int) {
        self.count = max(0, count)
        self.start = min(max(0, start), max(0, count - 1))
    }

    /// Whether a drag that moved by (dx, dy) so far is a sideways slide.
    public static func begins(dx: Double, dy: Double) -> Bool {
        abs(dx) >= startDistance && abs(dx) > abs(dy) * horizontalBias
    }

    /// The Space index for a horizontal travel of `dx` points since the slide started: linear, one per `step`.
    public func index(forTravel dx: Double, step: Double = SpaceScrub.step) -> Int {
        guard count > 0, step > 0 else { return 0 }
        let moved = Int((dx / step).rounded(.towardZero))
        return min(max(0, start + moved), count - 1)
    }
}
