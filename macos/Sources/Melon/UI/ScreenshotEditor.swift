import AppKit
import SwiftUI

// MARK: - Model

/// One freehand stroke or shape drawn over the screenshot.
struct ShotAnnotation: Identifiable {
    enum Tool: String, CaseIterable { case pen, highlighter, rectangle, arrow }
    let id = UUID()
    var tool: Tool
    var color: NSColor
    var width: CGFloat
    var points: [CGPoint]   // pen/highlighter: path; rectangle/arrow: [start, current]
}

/// A decorative gradient backdrop the screenshot floats on (CleanShot-style), or none.
struct ShotBackground: Identifiable, Equatable {
    let id: String
    let colors: [NSColor]      // empty = "None"
    var isNone: Bool { colors.isEmpty }
    static let none = ShotBackground(id: "none", colors: [])
    static let presets: [ShotBackground] = [
        .none,
        ShotBackground(id: "sunset", colors: [NSColor(srgbRed: 1.0, green: 0.42, blue: 0.42, alpha: 1), NSColor(srgbRed: 0.98, green: 0.69, blue: 0.30, alpha: 1)]),
        ShotBackground(id: "ocean",  colors: [NSColor(srgbRed: 0.26, green: 0.53, blue: 0.96, alpha: 1), NSColor(srgbRed: 0.40, green: 0.80, blue: 0.92, alpha: 1)]),
        ShotBackground(id: "violet", colors: [NSColor(srgbRed: 0.49, green: 0.34, blue: 0.94, alpha: 1), NSColor(srgbRed: 0.85, green: 0.44, blue: 0.94, alpha: 1)]),
        ShotBackground(id: "mint",   colors: [NSColor(srgbRed: 0.20, green: 0.78, blue: 0.60, alpha: 1), NSColor(srgbRed: 0.55, green: 0.90, blue: 0.66, alpha: 1)]),
        ShotBackground(id: "slate",  colors: [NSColor(srgbRed: 0.20, green: 0.22, blue: 0.28, alpha: 1), NSColor(srgbRed: 0.36, green: 0.40, blue: 0.48, alpha: 1)]),
        ShotBackground(id: "peach",  colors: [NSColor(srgbRed: 0.98, green: 0.76, blue: 0.62, alpha: 1), NSColor(srgbRed: 0.96, green: 0.60, blue: 0.66, alpha: 1)]),
    ]
}

// MARK: - Window host

@MainActor
final class ScreenshotEditorWindow: NSObject, NSWindowDelegate {
    static let shared = ScreenshotEditorWindow()
    private var window: NSWindow?

    static func present(_ image: NSImage) { shared.show(image) }

    private func show(_ image: NSImage) {
        window?.close()
        let view = ScreenshotEditorView(image: image, onClose: { [weak self] in self?.window?.close() })
        let host = NSHostingView(rootView: view)
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 980, height: 720),
                           styleMask: [.titled, .closable, .resizable, .miniaturizable, .fullSizeContentView],
                           backing: .buffered, defer: false)
        win.titlebarAppearsTransparent = true
        win.title = "Screenshot"
        win.isReleasedWhenClosed = false
        win.delegate = self
        win.contentView = host
        win.minSize = NSSize(width: 720, height: 520)
        win.center()
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        window = win
    }
    func windowWillClose(_ notification: Notification) { window = nil }
}

// MARK: - Editor view

struct ScreenshotEditorView: View {
    let image: NSImage
    var onClose: () -> Void

    @State private var annotations: [ShotAnnotation] = []
    @State private var live: ShotAnnotation?
    @State private var tool: ShotAnnotation.Tool = .pen
    @State private var color: Color = .red
    @State private var lineWidth: CGFloat = 4
    @State private var background: ShotBackground = .none
    @State private var padding: CGFloat = 48
    @State private var cornerRadius: CGFloat = 12
    @State private var shadow = true
    @State private var savedNote: String?

    private var hasBG: Bool { !background.isNone }

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            Divider().overlay(Color.white.opacity(0.08))
            GeometryReader { geo in
                let imgSize = image.size
                let pad = hasBG ? padding : 0
                let outer = CGSize(width: imgSize.width + pad * 2, height: imgSize.height + pad * 2)
                let scale = min(1, min((geo.size.width - 48) / outer.width, (geo.size.height - 48) / outer.height))
                ZStack {
                    canvas(imgSize: imgSize, pad: pad)
                        .frame(width: outer.width, height: outer.height)
                        .scaleEffect(scale)
                        // Reserve the SCALED size in layout (scaleEffect alone doesn't), so the canvas
                        // centers in the available area instead of overflowing/anchoring to a corner.
                        .frame(width: outer.width * scale, height: outer.height * scale)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(white: 0.12))
            }
        }
        .frame(minWidth: 720, minHeight: 520)
        .background(Color(white: 0.10).ignoresSafeArea())
    }

    // The composited canvas (background → image card → annotations). Interactive for drawing.
    private func canvas(imgSize: CGSize, pad: CGFloat) -> some View {
        ZStack {
            if hasBG {
                LinearGradient(colors: background.colors.map { Color(nsColor: $0) },
                               startPoint: .topLeading, endPoint: .bottomTrailing)
            }
            Image(nsImage: image)
                .resizable().frame(width: imgSize.width, height: imgSize.height)
                .clipShape(RoundedRectangle(cornerRadius: hasBG ? cornerRadius : 0))
                .shadow(color: .black.opacity(hasBG && shadow ? 0.35 : 0), radius: 24, y: 12)
                .overlay(
                    // Annotations are drawn in the image's coordinate space.
                    Canvas { ctx, _ in
                        for a in annotations { draw(a, in: &ctx) }
                        if let l = live { draw(l, in: &ctx) }
                    }
                    .frame(width: imgSize.width, height: imgSize.height)
                    .clipShape(RoundedRectangle(cornerRadius: hasBG ? cornerRadius : 0))
                )
                .padding(pad)
                .contentShape(Rectangle())
                .gesture(drawGesture(pad: pad))
        }
    }

    private func drawGesture(pad: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 0)
            .onChanged { v in
                let p = CGPoint(x: v.location.x - pad, y: v.location.y - pad)
                if live == nil {
                    live = ShotAnnotation(tool: tool, color: NSColor(color),
                                          width: tool == .highlighter ? lineWidth * 4 : lineWidth, points: [p])
                } else {
                    switch tool {
                    case .pen, .highlighter: live?.points.append(p)
                    case .rectangle, .arrow: live?.points = [live!.points[0], p]
                    }
                }
            }
            .onEnded { _ in if let l = live, l.points.count > 1 { annotations.append(l) }; live = nil }
    }

    private func draw(_ a: ShotAnnotation, in ctx: inout GraphicsContext) {
        let c = Color(nsColor: a.color).opacity(a.tool == .highlighter ? 0.35 : 1)
        switch a.tool {
        case .pen, .highlighter:
            var path = Path()
            if let first = a.points.first { path.move(to: first); for p in a.points.dropFirst() { path.addLine(to: p) } }
            ctx.stroke(path, with: .color(c), style: StrokeStyle(lineWidth: a.width, lineCap: .round, lineJoin: .round))
        case .rectangle:
            guard a.points.count == 2 else { return }
            let r = CGRect(x: min(a.points[0].x, a.points[1].x), y: min(a.points[0].y, a.points[1].y),
                           width: abs(a.points[1].x - a.points[0].x), height: abs(a.points[1].y - a.points[0].y))
            ctx.stroke(Path(roundedRect: r, cornerRadius: 4), with: .color(c), lineWidth: a.width)
        case .arrow:
            guard a.points.count == 2 else { return }
            ctx.stroke(arrowPath(a.points[0], a.points[1]), with: .color(c),
                       style: StrokeStyle(lineWidth: a.width, lineCap: .round, lineJoin: .round))
        }
    }

    private func arrowPath(_ s: CGPoint, _ e: CGPoint) -> Path {
        var path = Path()
        path.move(to: s); path.addLine(to: e)
        let angle = atan2(e.y - s.y, e.x - s.x)
        let head: CGFloat = max(12, lineWidth * 3)
        for a in [angle + .pi * 0.82, angle - .pi * 0.82] {
            path.move(to: e)
            path.addLine(to: CGPoint(x: e.x + cos(a) * head, y: e.y + sin(a) * head))
        }
        return path
    }

    // MARK: Toolbar

    private var toolbar: some View {
        HStack(spacing: 14) {
            // Backgrounds
            HStack(spacing: 6) {
                ForEach(ShotBackground.presets) { bg in
                    Button { background = bg } label: {
                        Group {
                            if bg.isNone {
                                Image(systemName: "nosign").font(.system(size: 12)).foregroundStyle(.white.opacity(0.7))
                            } else {
                                LinearGradient(colors: bg.colors.map { Color(nsColor: $0) }, startPoint: .topLeading, endPoint: .bottomTrailing)
                            }
                        }
                        .frame(width: 22, height: 22).clipShape(RoundedRectangle(cornerRadius: 5))
                        .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(.white.opacity(background == bg ? 0.9 : 0.15), lineWidth: 1.5))
                    }.buttonStyle(.plain).help(bg.id.capitalized)
                }
            }
            if hasBG {
                control("Shadow") { Toggle("", isOn: $shadow).labelsHidden().toggleStyle(.switch).controlSize(.mini) }
            }
            Divider().frame(height: 20).overlay(.white.opacity(0.1))
            // Tools
            HStack(spacing: 4) {
                ForEach(ShotAnnotation.Tool.allCases, id: \.self) { t in
                    Button { tool = t } label: {
                        Image(systemName: toolIcon(t)).font(.system(size: 13))
                            .frame(width: 28, height: 26)
                            .foregroundStyle(tool == t ? Color.white : .white.opacity(0.6))
                            .background(tool == t ? Color.white.opacity(0.18) : .clear, in: RoundedRectangle(cornerRadius: 6))
                    }.buttonStyle(.plain).help(t.rawValue.capitalized)
                }
                ColorPicker("", selection: $color, supportsOpacity: false).labelsHidden().frame(width: 32)
                Button { if !annotations.isEmpty { annotations.removeLast() } } label: {
                    Image(systemName: "arrow.uturn.backward").font(.system(size: 12)).frame(width: 26, height: 26)
                        .foregroundStyle(.white.opacity(0.7))
                }.buttonStyle(.plain).help("Undo").disabled(annotations.isEmpty)
            }
            Spacer()
            if let n = savedNote { Text(n).font(.system(size: 11)).foregroundStyle(.green) }
            // Actions
            actionButton("doc.on.doc", "Copy") { copy() }
            actionButton("square.and.arrow.down", "Save") { save() }
            actionButton("square.and.arrow.up", "Share") { share() }
            Button(action: onClose) { Image(systemName: "xmark").font(.system(size: 12)).foregroundStyle(.white.opacity(0.7)).frame(width: 26, height: 26) }
                .buttonStyle(.plain).help("Close")
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .frame(height: 46)
    }

    private func control<T: View>(_ label: String, @ViewBuilder _ c: () -> T) -> some View {
        HStack(spacing: 5) { Text(label).font(.system(size: 11)).foregroundStyle(.white.opacity(0.7)); c() }
    }
    private func actionButton(_ icon: String, _ label: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            HStack(spacing: 5) { Image(systemName: icon).font(.system(size: 11)); Text(label).font(.system(size: 12)) }
                .padding(.horizontal, 10).padding(.vertical, 5)
                .foregroundStyle(.white).background(Color.white.opacity(0.12), in: Capsule())
        }.buttonStyle(.plain)
    }
    private func toolIcon(_ t: ShotAnnotation.Tool) -> String {
        switch t { case .pen: return "pencil.tip"; case .highlighter: return "highlighter"
        case .rectangle: return "rectangle"; case .arrow: return "arrow.up.right" }
    }

    // MARK: Export — render the composite to an NSImage (matches the preview)

    private func renderComposite() -> NSImage? {
        let imgSize = image.size
        let pad = hasBG ? padding : 0
        let out = NSImage(size: NSSize(width: imgSize.width + pad * 2, height: imgSize.height + pad * 2))
        out.lockFocus()
        guard let ctx = NSGraphicsContext.current?.cgContext else { out.unlockFocus(); return nil }
        let full = CGRect(origin: .zero, size: out.size)
        if hasBG {
            let cs = CGColorSpaceCreateDeviceRGB()
            let grad = CGGradient(colorsSpace: cs, colors: background.colors.map { $0.cgColor } as CFArray, locations: [0, 1])!
            ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: full.height), end: CGPoint(x: full.width, y: 0), options: [])
        }
        let imgRect = CGRect(x: pad, y: pad, width: imgSize.width, height: imgSize.height)
        ctx.saveGState()
        if hasBG && shadow { ctx.setShadow(offset: CGSize(width: 0, height: -12), blur: 24, color: NSColor.black.withAlphaComponent(0.35).cgColor) }
        let clip = CGPath(roundedRect: imgRect, cornerWidth: hasBG ? cornerRadius : 0, cornerHeight: hasBG ? cornerRadius : 0, transform: nil)
        ctx.addPath(clip); ctx.clip()
        image.draw(in: imgRect)
        ctx.restoreGState()
        // Annotations (flip y: our points are top-left origin within the image).
        ctx.saveGState()
        ctx.translateBy(x: pad, y: pad + imgSize.height); ctx.scaleBy(x: 1, y: -1)
        for a in annotations { drawCG(a, ctx) }
        ctx.restoreGState()
        out.unlockFocus()
        return out
    }

    private func drawCG(_ a: ShotAnnotation, _ ctx: CGContext) {
        let alpha: CGFloat = a.tool == .highlighter ? 0.35 : 1
        ctx.setStrokeColor(a.color.withAlphaComponent(alpha).cgColor)
        ctx.setLineWidth(a.width); ctx.setLineCap(.round); ctx.setLineJoin(.round)
        switch a.tool {
        case .pen, .highlighter:
            guard let first = a.points.first else { return }
            ctx.beginPath(); ctx.move(to: first); for p in a.points.dropFirst() { ctx.addLine(to: p) }; ctx.strokePath()
        case .rectangle:
            guard a.points.count == 2 else { return }
            let r = CGRect(x: min(a.points[0].x, a.points[1].x), y: min(a.points[0].y, a.points[1].y),
                           width: abs(a.points[1].x - a.points[0].x), height: abs(a.points[1].y - a.points[0].y))
            ctx.addPath(CGPath(roundedRect: r, cornerWidth: 4, cornerHeight: 4, transform: nil)); ctx.strokePath()
        case .arrow:
            guard a.points.count == 2 else { return }
            let s = a.points[0], e = a.points[1]
            ctx.beginPath(); ctx.move(to: s); ctx.addLine(to: e)
            let angle = atan2(e.y - s.y, e.x - s.x); let head = max(12, a.width * 3)
            for ang in [angle + .pi * 0.82, angle - .pi * 0.82] { ctx.move(to: e); ctx.addLine(to: CGPoint(x: e.x + cos(ang) * head, y: e.y + sin(ang) * head)) }
            ctx.strokePath()
        }
    }

    private func pngData() -> Data? {
        guard let img = renderComposite(), let tiff = img.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff) else { return nil }
        return rep.representation(using: .png, properties: [:])
    }

    private func copy() {
        guard let img = renderComposite() else { return }
        NSPasteboard.general.clearContents(); NSPasteboard.general.writeObjects([img])
        flash("Copied")
    }
    private func save() {
        guard let data = pngData() else { return }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.png]
        panel.nameFieldStringValue = "Melon Screenshot.png"
        if panel.runModal() == .OK, let url = panel.url { try? data.write(to: url); flash("Saved") }
    }
    private func share() {
        guard let img = renderComposite() else { return }
        let picker = NSSharingServicePicker(items: [img])
        if let win = NSApp.keyWindow, let cv = win.contentView { picker.show(relativeTo: .zero, of: cv, preferredEdge: .minY) }
    }
    private func flash(_ s: String) {
        savedNote = s
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { if savedNote == s { savedNote = nil } }
    }
}
