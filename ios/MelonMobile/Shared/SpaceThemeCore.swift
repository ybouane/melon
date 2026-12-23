import MelonKit

/// A Space's colors and background, worked out with the Mac's own math (MelonKit `SpaceColors`, a port of
/// macos/…/UI/Theme.swift + ChromeLook.swift checked against the Mac's outputs), so a Space looks like itself on the phone:
/// the same frame tone, the same two-color gradient, the same glass tint and the same choice of dark or light text.
struct SpaceTheme: Equatable {
    /// The Mac's two backgrounds, plus This Phone's own `liquid` (the system's Liquid Glass, no Space color).
    enum Style: Equatable { case flat, glass, liquid }

    var accentHex: String?
    /// The second color as stored. Only a Flat background shows it (the Mac ignores it under Glass).
    var storedAccent2: String?
    var background: SpaceBackground
    var style: Style

    /// A private window's fixed color (the Mac's `Theme.privateAccent`), never a Space's.
    static let privateAccent = SpaceColors.privateAccent

    /// `background` is the Space record's string. A record without one gets the Mac's own default (Flat, Dark); the Mac
    /// itself would use the owner's default background from its Settings, which isn't synced.
    init(accent: String?, accent2: String? = nil, background raw: String?) {
        accentHex = accent
        background = SpaceBackground(raw: raw) ?? SpaceBackground()
        style = background.style == .glass ? .glass : .flat
        storedAccent2 = SpaceColors.hasSecond(accent2) ? accent2 : nil
    }

    init(space: SyncedSpace) { self.init(accent: space.accent, accent2: space.accent2, background: space.background) }

    private init(liquid accent: String, light: Bool) {
        accentHex = accent; storedAccent2 = nil
        background = SpaceBackground(style: .glass, light: light, noise: 0, seeThrough: 1)
        style = .liquid
    }

    /// This Phone is neutral (no Space color of its own): graphite on Liquid Glass.
    static let phone = SpaceTheme(liquid: "#A3A6AD", light: false)
    static let phoneLight = SpaceTheme(liquid: "#6C6F76", light: true)
    /// A private window on the Mac: Flat, Dark, its fixed purple, default grain.
    static let privateBrowsing = SpaceTheme(accent: privateAccent, background: "flat dark noise=0.50 see=0.50")

    var isLight: Bool { background.isLight }
    var rgb: SpaceColors.RGB { SpaceColors.accent(accentHex) }
    /// The second color when it shows: a Flat background with one is the Mac's lit two-color gradient.
    var accent2Hex: String? { style == .flat ? storedAccent2 : nil }
    var hasGradient: Bool { accent2Hex != nil }

    /// What the Space's surface looks like as one color: the frame tone, the gradient's average, or for Glass the Mac's
    /// tinted backdrop. Chips and tinted controls that stand for the Space use it.
    var tone: SpaceColors.RGB {
        switch style {
        case .liquid: return SpaceColors.frame(rgb, light: isLight)
        case .glass: return SpaceColors.visibleFrame(rgb, background)
        case .flat:
            return hasGradient ? MeshTone.average(self) : SpaceColors.frame(rgb, light: isLight)
        }
    }

    /// Dark text over this Space, decided like the Mac: by what is visible, not by the tone alone.
    var inkIsDark: Bool { style == .liquid ? isLight : SpaceColors.inkIsDark(rgb, on: background) }

    /// The Mac's foreground opacities over the frame.
    var ink: SpaceColors.Ink { SpaceColors.Ink(dark: inkIsDark) }

    /// What renders under Reduce Transparency, as on the Mac: Glass becomes Flat in the same tone (with its second
    /// color, if it has one), and the ink follows.
    func effective(reduceTransparency: Bool) -> SpaceTheme {
        guard reduceTransparency, style == .glass else { return self }
        var t = self
        t.background = background.effective(reduceTransparency: true)
        t.style = .flat
        return t
    }
}
