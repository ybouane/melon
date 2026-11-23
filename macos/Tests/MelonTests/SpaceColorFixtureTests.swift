import XCTest
import AppKit
@testable import Melon

/// What the Mac's own Theme functions make of a set of Space colors, written for Melon Mobile's test (ios/MelonKit
/// SpaceColorsTests): the phone ports the same math and must land on the same colors. `MELON_WRITE_COLOR_FIXTURE=1`
/// rewrites the file after a deliberate change; `MELON_SPACE_SWATCHES=<dir>` also renders each demo Space's frame as
/// the Mac draws it (PNG), for comparing with phone screenshots.
@MainActor final class SpaceColorFixtureTests: XCTestCase {
    /// The Mac's presets, colors like the owner's, and seeded random ones; with and without a second color.
    static var accents: [(String?, String?)] {
        var out: [(String?, String?)] = [(nil, nil), (Theme.privateAccent, nil)]
        for (_, hex) in AppModel.accentPalette { out.append((hex, nil)) }
        for hex in pastelAccents { out.append((hex, nil)) }
        for hex in ["1A1A1A", "EEA9D2", "FF9B72", "009200", "C4C1CE", "FF9EAD", "6CBAD9", "FFFEFE", "FF0500", "000000", "FFFFFF"] {
            out.append((hex, nil))
        }
        out += [("010220", "1A001F"), ("7AC74F", "3FA7A0"), ("#6C7BFF", "#F36DAE"), ("E0864A", "8A8A92"), ("FFFEFE", "000000")]
        var rng = SeededRandom(seed: 0x5BACE)
        for i in 0..<12 {
            let hex = String(format: "%06X", UInt32(truncatingIfNeeded: rng.next()) & 0xFFFFFF)
            let hex2 = i % 3 == 0 ? String(format: "%06X", UInt32(truncatingIfNeeded: rng.next()) & 0xFFFFFF) : nil
            out.append((hex, hex2))
        }
        return out
    }
    static let backgrounds: [String] = [
        "flat dark noise=0.50 see=0.50", "flat light noise=0.30 see=0.50", "glass dark noise=0.50 see=0.50",
        "glass light noise=0.60 see=0.73", "glass dark noise=0.50 see=1.00",
    ]
    /// Stored strings the parse must read like the Mac: current ones, the words older versions stored, and junk.
    static let raws: [String] = [
        "flat dark noise=0.50 see=0.50", "glass light noise=0.00 see=0.20", "gradient dark noise=0.45", "aurora dark see=0.5",
        "midnight", "paper", "paper dark", "noise", "flat", "glass", "  glass light see=1.40 noise=-1 ", "flat light bogus=2 see=x",
        "sparkles light", "", "dark",
    ]

    private static func rgb(_ c: NSColor) -> [Double] {
        let s = c.usingColorSpace(.sRGB)!
        return [s.redComponent, s.greenComponent, s.blueComponent].map { (Double($0) * 1e6).rounded() / 1e6 }
    }

    func testMobileFixtureIsCurrent() throws {
        let saved = Theme.look
        defer { Theme.look = saved }
        var cases: [[String: Any]] = []
        for (hex, hex2) in Self.accents {
            for raw in Self.backgrounds {
                let bg = SpaceBackground(raw: raw)!
                Theme.look.background = bg
                let accent = Theme.nsAccent(hex)
                var c: [String: Any] = [
                    "accentRGB": Self.rgb(accent),
                    "frame": Self.rgb(Theme.nsFrame(accent, light: bg.isLight)),
                    "glassInk": Self.rgb(Theme.glassInk(accent, light: bg.isLight)),
                    "glassTint": Theme.glassTint(bg.seeThrough),
                    "visibleFrame": Self.rgb(Theme.nsVisibleFrame(accent, bg)),
                    "inkIsDark": Theme.inkIsDark(accent, on: bg),
                    "grainOpacity": bg.grainOpacity,
                    "startRing": StartPage.palette(hex, light: bg.isLight).ring,
                ]
                if let hex { c["accent"] = hex }
                if let hex2 { c["accent2"] = hex2 }
                c["background"] = raw
                let p = Theme.meshPalette(hex, hex2: hex2, light: bg.isLight)
                c["mesh"] = ["base": Self.rgb(p.base), "primary": Self.rgb(p.primary), "warm": Self.rgb(p.warm), "cool": Self.rgb(p.cool)]
                if bg.style == .flat, let img = Theme.meshImage(hex, hex2: hex2, light: bg.isLight) {
                    c["meshPixels"] = Self.samples(img)
                }
                cases.append(c)
            }
        }
        // The grain tile's bytes: a checksum and the first few.
        let tile = Theme.grain.cgImage(forProposedRect: nil, context: nil, hints: nil)!
        let bytes = [UInt8](tile.dataProvider!.data! as Data)
        var fnv: UInt64 = 0xcbf2_9ce4_8422_2325
        for b in bytes { fnv = (fnv ^ UInt64(b)) &* 0x100_0000_01b3 }
        let parses: [[String: Any]] = Self.raws.map { raw in
            guard let b = SpaceBackground(raw: raw) else { return ["raw": raw] }
            return ["raw": raw, "style": b.style.rawValue, "tone": b.tone.rawValue, "noise": b.noise, "see": b.seeThrough,
                    "grainOpacity": b.grainOpacity, "canonical": b.raw]
        }
        let doc: [String: Any] = ["cases": cases, "parses": parses,
                                  "grain": ["size": tile.width, "fnv1a": String(fnv, radix: 16), "head": Array(bytes.prefix(32)).map(Int.init)]]
        let data = try JSONSerialization.data(withJSONObject: doc, options: [.sortedKeys, .prettyPrinted])
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("ios/MelonKit/Tests/Fixtures/space-colors.json")
        if ProcessInfo.processInfo.environment["MELON_WRITE_COLOR_FIXTURE"] == "1" {
            try data.write(to: url)
        }
        let onDisk = try Data(contentsOf: url)
        let parse = { (d: Data) in try JSONSerialization.jsonObject(with: d) as? NSDictionary }
        XCTAssertEqual(try parse(onDisk), try parse(data), "run with MELON_WRITE_COLOR_FIXTURE=1 to refresh the phone's fixture")

        if let dir = ProcessInfo.processInfo.environment["MELON_SPACE_SWATCHES"] { try Self.writeSwatches(to: dir) }
    }

    /// Pixels of the 240×150 gradient bitmap at fixed spots, as stored (row 0 at the top), 0…255.
    static func samples(_ img: CGImage) -> [[Int]] {
        let data = img.dataProvider!.data! as Data
        return [(0, 0), (12, 10), (120, 75), (230, 140), (200, 20), (40, 130), (150, 5), (239, 149)].map { x, y in
            let o = y * img.bytesPerRow + x * 4
            return [x, y, Int(data[o]), Int(data[o + 1]), Int(data[o + 2])]
        }
    }

    // MARK: Swatches

    /// The phone's demo Spaces (ios/MelonMobile/Drawer/SpaceDirectory.swift), as the Mac paints its window frame.
    static let demoSpaces: [(name: String, hex: String, hex2: String?, bg: String)] = [
        ("Melon", "7AC74F", "3FA7A0", "flat dark noise=0.45 see=0.50"),
        ("Research", "6CBAD9", nil, "glass light noise=0.00 see=0.20"),
        ("Server", "E0864A", nil, "flat light noise=0.30 see=0.50"),
        ("Studio", "FF9B72", nil, "glass dark noise=0.50 see=0.67"),
        ("Private", Theme.privateAccent, nil, "flat dark noise=0.50 see=0.50"),
    ]

    static func writeSwatches(to dir: String) throws {
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let saved = Theme.look
        defer { Theme.look = saved }
        let w = 600, h = 380
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        for s in demoSpaces {
            let bg = SpaceBackground(raw: s.bg)!
            Theme.look.background = bg
            let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            let rect = CGRect(x: 0, y: 0, width: w, height: h)
            if bg.style == .flat {
                // ChromeBackgroundView: the surface image stretched over the window, then grain (overlay blend).
                ctx.interpolationQuality = .high
                ctx.draw(Theme.surfaceImage(s.hex, hex2: s.hex2, light: bg.isLight)!, in: rect)
                let grain = Theme.grain.cgImage(forProposedRect: nil, context: nil, hints: nil)!
                ctx.saveGState()
                ctx.setBlendMode(.overlay); ctx.setAlpha(bg.grainOpacity)
                ctx.draw(grain, in: CGRect(x: 0, y: 0, width: grain.width, height: grain.height))
                ctx.restoreGState()
            } else {
                // Glass shows the desktop blurred; this is the backdrop the Mac assumes for it (Theme.nsVisibleFrame).
                ctx.setFillColor(Theme.nsVisibleFrame(Theme.nsAccent(s.hex), bg).usingColorSpace(.sRGB)!.cgColor)
                ctx.fill(rect)
            }
            // The active-tab pill and a line of text, in the Mac's ink for this frame.
            let dark = Theme.inkIsDark(Theme.nsAccent(s.hex), on: bg)
            let ink: (CGFloat) -> CGColor = { a in (dark ? NSColor.black : NSColor.white).withAlphaComponent(a).cgColor }
            ctx.setFillColor(ink(0.13 + (dark ? 0 : 0.03)))
            ctx.addPath(CGPath(roundedRect: CGRect(x: 24, y: h - 84, width: 220, height: 40), cornerWidth: 9, cornerHeight: 9, transform: nil))
            ctx.fillPath()
            ctx.setFillColor(ink(dark ? 0.92 : 0.95))
            ctx.fill(CGRect(x: 40, y: h - 68, width: 140, height: 8))
            let url = URL(fileURLWithPath: dir).appendingPathComponent("desktop-\(s.name.lowercased()).png")
            let rep = NSBitmapImageRep(cgImage: ctx.makeImage()!)
            try rep.representation(using: .png, properties: [:])!.write(to: url)
        }
    }
}
