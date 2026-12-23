// Makes the launcher icon layers from the iOS app icon. Run from the repo root when that icon changes:
//   swift android/tools/make-icon.swift
import AppKit

let source = "ios/MelonMobile/Assets.xcassets/AppIcon.appiconset/AppIcon.png"
let res = "android/app/src/main/res/drawable-nodpi"
let layer = 432        // 108dp at xxxhdpi
let visible = 288      // the 72dp a launcher mask shows: the iOS artwork goes here
let inset = (layer - visible) / 2

func pixels(_ image: CGImage, _ side: Int) -> [UInt8] {
    var data = [UInt8](repeating: 0, count: side * side * 4)
    let context = CGContext(data: &data, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
    return data
}

func write(_ data: [UInt8], _ side: Int, _ path: String) {
    let provider = CGDataProvider(data: Data(data) as CFData)!
    let image = CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
                        space: CGColorSpace(name: CGColorSpace.sRGB)!,
                        bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                        provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)!
    try! NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path))
}

let image = NSImage(contentsOfFile: source)!.cgImage(forProposedRect: nil, context: nil, hints: nil)!
let art = pixels(image, visible)
try! FileManager.default.createDirectory(atPath: res, withIntermediateDirectories: true)

// Background: the artwork, its edge pixels stretched outwards (the artwork's own backdrop is a soft gradient).
var background = [UInt8](repeating: 0, count: layer * layer * 4)
// Silhouette for themed icons: the coloured parts of the slice (the seeds and the white stripe stay open).
var mono = [UInt8](repeating: 0, count: layer * layer * 4)
for y in 0..<layer {
    for x in 0..<layer {
        let ax = min(max(x - inset, 0), visible - 1), ay = min(max(y - inset, 0), visible - 1)
        let from = (ay * visible + ax) * 4, to = (y * layer + x) * 4
        for c in 0..<4 { background[to + c] = art[from + c] }
        guard x >= inset, y >= inset, x < inset + visible, y < inset + visible else { continue }
        let r = Double(art[from]), g = Double(art[from + 1]), b = Double(art[from + 2])
        let high = max(r, g, b), low = min(r, g, b)
        let saturation = high == 0 ? 0 : (high - low) / high
        let alpha = UInt8(min(max((saturation - 0.16) / 0.14, 0), 1) * 255)
        for c in 0..<4 { mono[to + c] = alpha }   // premultiplied white
    }
}
write(background, layer, res + "/ic_launcher_background.png")
write(mono, layer, res + "/ic_launcher_monochrome.png")
print("wrote \(res)")
