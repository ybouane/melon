import AppKit
import SwiftUI

/// The glass behind Melon's AppKit cards (the password Save banner, autofill / install prompts): Liquid Glass
/// (`NSGlassEffectView`) with a veil of the raised surface color on macOS 26, the opaque raised card with Reduce
/// Transparency or on earlier systems. The card follows the chrome's tone (light or dark), so its labels should use the
/// semantic colors (`labelColor`, `secondaryLabelColor`).
@MainActor
enum GlassBackdrop {
    /// Puts the backdrop under `card`'s content, sets the card's appearance from the tone, and gives it its shadow.
    static func install(in card: NSView, cornerRadius r: CGFloat) {
        card.wantsLayer = true
        card.appearance = NSAppearance(named: Theme.isLight ? .aqua : .darkAqua)
        let raised = NSColor(Theme.raised)
        if #available(macOS 26, *), !A11y.reduceTransparency {
            let glass = NSGlassEffectView(frame: card.bounds)
            glass.cornerRadius = r
            glass.tintColor = raised.withAlphaComponent(Theme.isLight ? 0.55 : 0.62)
            glass.autoresizingMask = [.width, .height]
            // Over a web page the glass's backdrop shows as a light square past its rounded corners: mask it to its shape
            // (the card's shadow then follows the rounded glass too).
            glass.wantsLayer = true
            glass.layer?.cornerRadius = r
            glass.layer?.cornerCurve = .continuous
            glass.layer?.masksToBounds = true
            card.addSubview(glass, positioned: .below, relativeTo: nil)
            card.layer?.backgroundColor = nil
            card.layer?.borderWidth = 0
        } else {
            card.layer?.backgroundColor = raised.cgColor
            card.layer?.cornerRadius = r
            card.layer?.cornerCurve = .continuous
            card.layer?.borderColor = NSColor(Theme.raisedBorder).cgColor
            card.layer?.borderWidth = 1
        }
        card.layer?.shadowColor = NSColor.black.cgColor
        card.layer?.shadowOpacity = Theme.isLight ? 0.18 : 0.35
        card.layer?.shadowRadius = 18
        card.layer?.shadowOffset = NSSize(width: 0, height: -6)
    }

    /// The green of the cards' leading symbol, a shade deeper on the light card so it holds its contrast.
    static var symbolTint: NSColor {
        Theme.isLight ? NSColor(calibratedRed: 0.20, green: 0.55, blue: 0.24, alpha: 1)
                      : NSColor(calibratedRed: 0.55, green: 0.78, blue: 0.45, alpha: 1)
    }
}
