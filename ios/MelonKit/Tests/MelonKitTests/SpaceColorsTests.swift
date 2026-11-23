import Foundation
import Testing
@testable import MelonKit

// The phone paints a Space with the Mac's own color math. The fixture is what the Mac's Theme functions return for the
// same inputs (written by the Mac's SpaceColorFixtureTests): presets, colors like the owner's and random ones, Dark and
// Light, Flat and Glass, with and without a second color.

private struct Fixture: Decodable {
    struct Case: Decodable {
        var accent: String?, accent2: String?, background: String
        var accentRGB, frame, glassInk, visibleFrame: [Double]
        var glassTint, grainOpacity: Double
        var startRing: String
        var inkIsDark: Bool
        var mesh: [String: [Double]]
        var meshPixels: [[Int]]?
    }
    struct Parse: Decodable {
        var raw: String
        var style: String?, tone: String?, canonical: String?
        var noise: Double?, see: Double?, grainOpacity: Double?
    }
    struct Grain: Decodable { var size: Int; var fnv1a: String; var head: [Int] }
    var cases: [Case]
    var parses: [Parse]
    var grain: Grain
}

private let fixture: Fixture = {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Fixtures/space-colors.json")
    return try! JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
}()

/// Under half a step of 8-bit color: the same color on screen.
private let tolerance = 0.5 / 255

private func distance(_ c: SpaceColors.RGB, _ want: [Double]) -> Double {
    max(abs(c.r - want[0]), abs(c.g - want[1]), abs(c.b - want[2]))
}

private func close(_ c: SpaceColors.RGB, _ want: [Double], _ what: String, _ k: Fixture.Case) -> Bool {
    let d = distance(c, want)
    if d > tolerance {
        Issue.record("\(what) for \(k.accent ?? "nil")/\(k.accent2 ?? "-") \(k.background): \(c.hex) vs Mac \(SpaceColors.RGB(want[0], want[1], want[2]).hex) (Δ \(d * 255)/255)")
        return false
    }
    return true
}

@Test func backgroundsParseLikeTheMac() {
    for p in fixture.parses {
        let b = SpaceBackground(raw: p.raw)
        guard let style = p.style else { #expect(b == nil, "\(p.raw)"); continue }
        #expect(b?.style.rawValue == style, "\(p.raw)")
        #expect(b?.isLight == (p.tone == "light"), "\(p.raw)")
        #expect(b?.noise == p.noise && b?.seeThrough == p.see, "\(p.raw)")
        #expect(b?.grainOpacity == p.grainOpacity, "\(p.raw)")
        #expect(b?.raw == p.canonical, "\(p.raw)")
    }
}

@Test func frameColorsMatchTheMac() {
    #expect(fixture.cases.count > 200)
    for k in fixture.cases {
        let bg = SpaceBackground(raw: k.background)!
        let a = SpaceColors.accent(k.accent)
        _ = close(a, k.accentRGB, "accent", k)
        _ = close(SpaceColors.frame(a, light: bg.isLight), k.frame, "frame", k)
        _ = close(SpaceColors.glassInk(a, light: bg.isLight), k.glassInk, "glassInk", k)
        _ = close(SpaceColors.visibleFrame(a, bg), k.visibleFrame, "visibleFrame", k)
        #expect(abs(SpaceColors.glassTint(bg.seeThrough) - k.glassTint) < 1e-9)
        #expect(abs(bg.grainOpacity - k.grainOpacity) < 1e-9)
        #expect(SpaceColors.inkIsDark(a, on: bg) == k.inkIsDark, "ink for \(k.accent ?? "nil") \(k.background)")
        // The Mac writes the ring as "rgba(r,g,b,a)" with truncated channels.
        let ring = SpaceColors.startRing(k.accent, light: bg.isLight)
        let want = k.startRing.dropFirst(5).split(separator: ",").prefix(3).compactMap { Int($0) }
        let got = [ring.r, ring.g, ring.b].map { Int($0 * 255) }
        #expect(zip(got, want).allSatisfy { abs($0 - $1) <= 1 }, "start ring \(got) vs Mac \(want) for \(k.accent ?? "nil")")
    }
}

/// A gradient color whose luminance sits right on its cap can take one darkening step (×0.96) more or less on either
/// side (the Mac converts in single precision): still the same color family, a few levels apart.
private func onCapBoundary(_ c: SpaceColors.RGB, _ want: [Double]) -> Bool {
    [0.96, 1 / 0.96].contains { f in distance(SpaceColors.RGB(c.r * f, c.g * f, c.b * f), want) <= tolerance }
}

private func paletteIsBoundary(_ k: Fixture.Case) -> Bool {
    let p = SpaceColors.meshPalette(k.accent, hex2: k.accent2, light: SpaceBackground(raw: k.background)!.isLight)
    return zip([p.base, p.primary, p.warm, p.cool], ["base", "primary", "warm", "cool"])
        .contains { distance($0, k.mesh[$1]!) > tolerance }
}

@Test func gradientPaletteMatchesTheMac() {
    var boundary = 0
    for k in fixture.cases {
        let bg = SpaceBackground(raw: k.background)!
        let p = SpaceColors.meshPalette(k.accent, hex2: k.accent2, light: bg.isLight)
        for (c, name) in zip([p.base, p.primary, p.warm, p.cool], ["base", "primary", "warm", "cool"]) {
            let want = k.mesh[name]!
            if distance(c, want) <= tolerance { continue }
            if onCapBoundary(c, want) { boundary += 1; continue }
            _ = close(c, want, "mesh.\(name)", k)
        }
    }
    #expect(boundary <= 4)
}

@Test func gradientBitmapMatchesTheMac() throws {
    for k in fixture.cases {
        guard let samples = k.meshPixels, !paletteIsBoundary(k) else { continue }
        let bg = SpaceBackground(raw: k.background)!
        let img = try #require(SpaceColors.meshImage(k.accent, hex2: k.accent2, light: bg.isLight))
        let data = try #require(img.dataProvider?.data) as Data
        for s in samples {
            let o = s[1] * img.bytesPerRow + s[0] * 4
            let got = [Int(data[o]), Int(data[o + 1]), Int(data[o + 2])]
            let off = zip(got, s[2...]).map { abs($0 - $1) }.max()!
            #expect(off <= 1, "pixel \(s[0]),\(s[1]) of \(k.accent ?? "nil")/\(k.accent2 ?? "-") \(k.background): \(got) vs Mac \(Array(s[2...]))")
        }
    }
}

@Test func grainIsTheMacsTile() {
    let bytes = SpaceColors.grainBytes(fixture.grain.size)
    var fnv: UInt64 = 0xcbf2_9ce4_8422_2325
    for b in bytes { fnv = (fnv ^ UInt64(b)) &* 0x100_0000_01b3 }
    #expect(Array(bytes.prefix(32)).map(Int.init) == fixture.grain.head)
    #expect(String(fnv, radix: 16) == fixture.grain.fnv1a)
}

@Test func defaultsFollowTheMac() {
    // No color is the Mac's slate, not melon green; "#" is optional.
    #expect(SpaceColors.accent(nil).hex == "#6B7280")
    #expect(SpaceColors.accent("zz").hex == "#6B7280")
    #expect(SpaceColors.accent("#7AC74F") == SpaceColors.accent("7AC74F"))
    // The Generic RGB mix is what makes the Mac's frame lighter than an sRGB mix would.
    #expect(SpaceColors.frame(SpaceColors.accent("7AC74F"), light: false).hex == "#5B933D")
    #expect(SpaceBackground(raw: nil) == nil)
    #expect(SpaceBackground(raw: "glass dark see=0.5")!.effective(reduceTransparency: true).style == .flat)
}
