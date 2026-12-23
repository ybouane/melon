import UIKit

/// The demo's pictures (Android draws its own the same way).
nonisolated enum DemoImages {
    /// A stand-in picture for an image path in the demo: a gradient card with the file's name.
    static func card(_ path: String) -> Data {
        let name = (path as NSString).lastPathComponent
        let hue = CGFloat(name.unicodeScalars.reduce(7) { ($0 * 31 + Int($1.value)) % 360 }) / 360
        let size = CGSize(width: 640, height: 420)
        let img = UIGraphicsImageRenderer(size: size).image { c in
            let colors = [UIColor(hue: hue, saturation: 0.6, brightness: 0.9, alpha: 1).cgColor,
                          UIColor(hue: (hue + 0.16).truncatingRemainder(dividingBy: 1), saturation: 0.7, brightness: 0.7, alpha: 1).cgColor]
            let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray, locations: [0, 1])!
            c.cgContext.drawLinearGradient(g, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            (name as NSString).draw(at: CGPoint(x: 28, y: size.height - 64),
                                    withAttributes: [.font: UIFont.systemFont(ofSize: 30, weight: .semibold), .foregroundColor: UIColor.white])
        }
        return img.pngData() ?? Data()
    }

    static let sample: Data = {
        let size = CGSize(width: 640, height: 480)
        let r = UIGraphicsImageRenderer(size: size, format: { let f = UIGraphicsImageRendererFormat(); f.scale = 1; return f }())
        return r.pngData { ctx in
            let cg = ctx.cgContext
            let colors = [UIColor(red: 0.98, green: 0.36, blue: 0.42, alpha: 1).cgColor, UIColor(red: 0.99, green: 0.72, blue: 0.38, alpha: 1).cgColor]
            if let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray, locations: [0, 1]) {
                cg.drawLinearGradient(g, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            }
            UIColor(red: 0.20, green: 0.55, blue: 0.30, alpha: 1).setFill()
            cg.fillEllipse(in: CGRect(x: 170, y: 90, width: 300, height: 300))
            UIColor(red: 0.95, green: 0.30, blue: 0.35, alpha: 1).setFill()
            cg.fillEllipse(in: CGRect(x: 190, y: 110, width: 260, height: 260))
            UIColor(white: 0.1, alpha: 0.85).setFill()
            for (x, y) in [(260, 190), (330, 170), (380, 230), (300, 260), (240, 280), (350, 300)] {
                cg.fillEllipse(in: CGRect(x: x, y: y, width: 14, height: 22))
            }
        }
    }()
}
