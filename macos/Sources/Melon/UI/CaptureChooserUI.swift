import AppKit
import SwiftUI

/// The premium "Take Screenshot" chooser — four cards (Visible · Full Page · Region · Element). Matches
/// the web studio's look so the whole capture flow feels coherent.
struct CaptureChooserView: View {
    var onPick: (ScreenshotCapture.Mode) -> Void
    var onCancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(t("Take Screenshot")).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer()
                Button(action: onCancel) {
                    Image(systemName: "xmark").font(.system(size: 10, weight: .bold))
                        .foregroundStyle(Theme.textMuted).frame(width: 20, height: 20)
                        .background(Theme.elevated, in: Circle()).contentShape(Circle())
                }.buttonStyle(.plain)
            }
            HStack(spacing: 10) {
                card("rectangle.inset.filled", t("Visible"), t("Current view"), .viewport)
                card("macwindow", t("Window"), t("Pick a window"), .pickWindow)
                card("display", t("Full Screen"), t("The whole display"), .screen)
                card("doc.plaintext", t("Full Page"), t("Top → bottom"), .fullPage)
                card("crop", t("Region"), t("Drag to select"), .region)
                card("square.dashed.inset.filled", t("Element"), t("Pick on page"), .element)
            }
        }
        .padding(16)
        .frame(width: 660)
        .glassSurface(cornerRadius: 16, veil: 0)
    }

    private func card(_ icon: String, _ title: String, _ sub: String, _ mode: ScreenshotCapture.Mode) -> some View {
        CaptureCard(icon: icon, title: title, sub: sub) { onPick(mode) }
    }
}

private struct CaptureCard: View {
    let icon: String, title: String, sub: String
    var run: () -> Void
    @State private var hover = false
    var body: some View {
        Button(action: run) {
            VStack(spacing: 7) {
                Image(systemName: icon).font(.system(size: 21, weight: .regular))
                    .foregroundStyle(hover ? .white : Theme.text)
                    .frame(height: 26)
                Text(title).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.text)
                Text(sub).font(.system(size: 10)).foregroundStyle(hover ? .white : .white.opacity(0.78))
            }
            .frame(maxWidth: .infinity).padding(.vertical, 14)
            .background(
                RoundedRectangle(cornerRadius: 12)
                    .fill(hover ? Theme.accent(nil).opacity(0.9) : Theme.elevated))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.white.opacity(hover ? 0 : 0.06), lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hover = $0 }
        .animation(Motion.anim(.easeOut(duration: 0.12)), value: hover)
    }
}

/// The recording counterpart of the screenshot chooser — pick the recording scope (This Tab · Window ·
/// Full Screen) with the same premium cards, so screenshot and recording feel like one feature.
@available(macOS 13.0, *)
struct RecordChooserView: View {
    var onPick: (ScreenRecorder.Scope) -> Void
    var onCancel: () -> Void
    /// The card's height changed (the camera row shows or hides): the panel refits.
    var onResize: () -> Void = {}
    @State private var camera = CameraRecorder.enabled
    @State private var systemAudio = ScreenRecorder.recordsSystemAudio
    @State private var cameraId = CameraRecorder.chosenCamera()?.uniqueID ?? ""
    @State private var micId = CameraRecorder.effectiveMicId
    @ObservedObject private var preview = CameraPreview.shared
    @StateObject private var meter = MicMeter()
    private let cameras = CameraRecorder.cameras()
    private let microphones = CameraRecorder.microphones()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(t("Record Screen")).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer()
                Button(action: onCancel) {
                    Image(systemName: "xmark").font(.system(size: 10, weight: .bold))
                        .foregroundStyle(Theme.textMuted).frame(width: 20, height: 20)
                        .background(Theme.elevated, in: Circle()).contentShape(Circle())
                }.buttonStyle(.plain)
            }
            HStack(spacing: 10) {
                CaptureCard(icon: "rectangle.inset.filled", title: t("Tab"), sub: t("Follows the active tab")) { onPick(.tab) }
                CaptureCard(icon: "macwindow", title: t("Window"), sub: t("The Melon window")) { onPick(.window) }
                CaptureCard(icon: "display", title: t("Full Screen"), sub: t("The whole display")) { onPick(.display) }
            }
            HStack {
                // The sound the computer plays, recorded in the file (muted or turned down afterwards in the editor).
                Toggle(isOn: $systemAudio) {
                    HStack(spacing: 6) {
                        Image(systemName: "speaker.wave.2").font(.system(size: 11))
                        Text(t("Record system audio")).font(.system(size: 12))
                    }.foregroundStyle(Theme.text)
                }
                .toggleStyle(.switch).controlSize(.mini)
                Spacer()
            }
            .onChange(of: systemAudio) { ScreenRecorder.recordsSystemAudio = $0 }
            // The voice in the file, with the camera or without it (the editor mixes it in, or mutes it).
            HStack(spacing: 6) {
                Image(systemName: "mic").font(.system(size: 11)).foregroundStyle(Theme.textMuted).frame(width: 16)
                Text(t("Microphone")).font(.system(size: 12)).foregroundStyle(Theme.text)
                Picker(t("Microphone"), selection: $micId) {
                    ForEach([(CameraRecorder.noMic, t("Off"))] + microphones.map { ($0.uniqueID, $0.localizedName) }, id: \.0) { Text($0.1).tag($0.0) }
                }
                .labelsHidden().pickerStyle(.menu).controlSize(.small)
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
            .onChange(of: micId) { CameraRecorder.micId = $0; meter.start() }
            if micId != CameraRecorder.noMic {
                // Proof the microphone works: the bar moves with the voice; silence for a few seconds says so.
                HStack(spacing: 8) {
                    MicLevelBar(level: meter.level).frame(height: 5)
                    Text(meter.denied ? t("Microphone access is off") : meter.silent ? t("No sound detected") : "")
                        .font(.system(size: 11)).foregroundStyle(Theme.textMuted)
                        .fixedSize()
                }
                .padding(.leading, 22)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(meter.denied ? t("Microphone access is off") : meter.silent ? t("No sound detected") : t("Microphone level"))
                .accessibilityValue(t("{value} percent", ["value": Int(meter.level * 100)]))
            }
            HStack {
                // The webcam in a bubble over the recording (placed, sized or hidden afterwards in the editor).
                Toggle(isOn: $camera) {
                    HStack(spacing: 6) {
                        Image(systemName: "web.camera").font(.system(size: 11))
                        Text(t("Include camera")).font(.system(size: 12))
                    }.foregroundStyle(Theme.text)
                }
                .toggleStyle(.switch).controlSize(.mini)
                Spacer()
            }
            .onChange(of: camera) { on in
                CameraRecorder.enabled = on
                if on { preview.start() } else { preview.stop() }
                onResize()
            }
            if camera {
                HStack(spacing: 12) {
                    CameraPreviewView(session: preview.session)
                        .frame(width: 58, height: 58)
                        .clipShape(Circle())
                        .overlay(Circle().stroke(Color.white.opacity(0.22), lineWidth: 1))
                        .overlay {
                            if preview.session == nil {
                                Image(systemName: "video.slash").font(.system(size: 14)).foregroundStyle(Theme.textMuted)
                            }
                        }
                        .accessibilityLabel(t("Camera preview"))
                    VStack(alignment: .leading, spacing: 6) {
                        devicePicker(icon: "web.camera", label: t("Camera"), selection: $cameraId,
                                     items: cameras.map { ($0.uniqueID, $0.localizedName) })
                    }
                }
                .transition(.opacity)
                .onChange(of: cameraId) { CameraRecorder.cameraId = $0; preview.start() }
            }
        }
        .onAppear { if camera { preview.start() }; meter.start() }
        .onDisappear { meter.stop() }
        .padding(16)
        .frame(width: 380)
        .glassSurface(cornerRadius: 16, veil: 0)
    }
    /// A compact device menu with its symbol (camera or microphone).
    private func devicePicker(icon: String, label: String, selection: Binding<String>, items: [(String, String)]) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.system(size: 11)).foregroundStyle(Theme.textMuted).frame(width: 16)
            Picker(label, selection: selection) {
                ForEach(items, id: \.0) { Text($0.1).tag($0.0) }
            }
            .labelsHidden().pickerStyle(.menu).controlSize(.small)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The microphone's level as a thin rounded bar.
struct MicLevelBar: View {
    let level: Double
    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.elevated)
                Capsule().fill(level > 0.85 ? Color.orange : Color.green)
                    .frame(width: max(5, g.size.width * level))
                    .opacity(level > 0.02 ? 1 : 0)
            }
        }
        .animation(Motion.anim(.linear(duration: 0.06)), value: level)
    }
}

/// A full-bleed drag-select overlay placed over the page. The user drags a rectangle; on mouse-up it
/// reports the selection in TOP-LEFT view-point coordinates (matching web/snapshot space), or nil if
/// cancelled (Esc or a too-small drag).
final class RegionSelectWindow: NSPanel {
    private let onDone: (CGRect?) -> Void

    /// `screenFrame` — the overlay spans the whole screen (so the size badge can render OUTSIDE the web
    /// view). `allowedScreenRect` — the web view's rect (screen coords); selection is restricted to it and
    /// the returned rect is relative to it (top-left origin), so the caller crops the page snapshot cleanly.
    init(screenFrame: NSRect, allowedScreenRect: NSRect, onDone: @escaping (CGRect?) -> Void) {
        self.onDone = onDone
        super.init(contentRect: screenFrame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isFloatingPanel = true
        level = .modalPanel
        backgroundColor = .clear
        isOpaque = false
        hasShadow = false
        // The allowed rect in the panel's LOCAL coords (the panel origin is screenFrame.origin).
        let allowedLocal = NSRect(x: allowedScreenRect.minX - screenFrame.minX,
                                  y: allowedScreenRect.minY - screenFrame.minY,
                                  width: allowedScreenRect.width, height: allowedScreenRect.height)
        let v = RegionView(frame: NSRect(origin: .zero, size: screenFrame.size), allowed: allowedLocal)
        v.onFinish = { [weak self] rectTopLeft in self?.finish(rectTopLeft) }
        v.onCancel = { [weak self] in self?.finish(nil) }
        contentView = v
    }
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { finish(nil) }

    private func finish(_ rect: CGRect?) {
        let cb = onDone
        orderOut(nil)
        cb(rect)
    }
}

private final class RegionView: NSView {
    var onFinish: ((CGRect) -> Void)?
    var onCancel: (() -> Void)?
    /// The capturable area (local, bottom-left origin) — selection is clamped to this.
    private let allowed: NSRect
    private var start: NSPoint?
    private var current: NSPoint?

    init(frame: NSRect, allowed: NSRect) { self.allowed = allowed; super.init(frame: frame) }
    required init?(coder: NSCoder) { fatalError() }

    override var acceptsFirstResponder: Bool { true }
    override func viewDidMoveToWindow() { window?.makeFirstResponder(self) }
    override func resetCursorRects() { addCursorRect(allowed, cursor: .crosshair) }

    /// Clamp a point into the allowed capture area.
    private func clamp(_ p: NSPoint) -> NSPoint {
        NSPoint(x: min(max(p.x, allowed.minX), allowed.maxX), y: min(max(p.y, allowed.minY), allowed.maxY))
    }

    override func mouseDown(with event: NSEvent) { start = clamp(convert(event.locationInWindow, from: nil)); current = start; needsDisplay = true }
    override func mouseDragged(with event: NSEvent) { current = clamp(convert(event.locationInWindow, from: nil)); needsDisplay = true }
    override func mouseUp(with event: NSEvent) {
        guard let s = start, let c = current else { onCancel?(); return }
        let r = NSRect(x: min(s.x, c.x), y: min(s.y, c.y), width: abs(c.x - s.x), height: abs(c.y - s.y))
        // Enforce a 32×32 minimum (matches the editor's crop tool) — anything smaller is treated as cancel.
        if r.width < 32 || r.height < 32 { onCancel?(); return }
        // Return relative to the allowed (web view) rect, flipped to TOP-LEFT origin (web/snapshot space).
        let topLeft = CGRect(x: r.minX - allowed.minX, y: allowed.maxY - r.maxY, width: r.width, height: r.height)
        onFinish?(topLeft)
    }
    override func keyDown(with event: NSEvent) { if event.keyCode == 53 { onCancel?() } else { super.keyDown(with: event) } }

    override func draw(_ dirtyRect: NSRect) {
        let ctx = NSGraphicsContext.current?.cgContext
        // Dim everything; the area OUTSIDE the capturable region is dimmed a touch more so the web view
        // reads as the active target.
        NSColor.black.withAlphaComponent(0.45).setFill()
        bounds.fill()
        NSColor.black.withAlphaComponent(0.0).setFill()
        ctx?.setBlendMode(.clear); ctx?.fill(allowed); ctx?.setBlendMode(.normal)
        NSColor.black.withAlphaComponent(0.28).setFill(); allowed.fill()
        // A faint frame around the capturable area.
        NSColor.white.withAlphaComponent(0.18).setStroke()
        let edge = NSBezierPath(rect: allowed.insetBy(dx: 0.5, dy: 0.5)); edge.lineWidth = 1; edge.stroke()

        guard let s = start, let c = current else { drawHint(); return }
        let sel = NSRect(x: min(s.x, c.x), y: min(s.y, c.y), width: abs(c.x - s.x), height: abs(c.y - s.y))
        // Punch a clear hole for the selection.
        ctx?.setBlendMode(.clear); ctx?.fill(sel); ctx?.setBlendMode(.normal)
        NSColor.white.withAlphaComponent(0.95).setStroke()
        let path = NSBezierPath(rect: sel); path.lineWidth = 1.5; path.stroke()
        // Dimensions badge — above the selection, flipped below if it would clip the top of the screen.
        let dims = "\(Int(sel.width)) × \(Int(sel.height))"
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11, weight: .semibold), .foregroundColor: NSColor.white]
        let sz = (dims as NSString).size(withAttributes: attrs)
        let bw = sz.width + 12, bh = sz.height + 6
        var by = sel.maxY + 6
        if by + bh > bounds.maxY - 2 { by = sel.minY - 6 - bh }          // flip below if it'd clip the top
        let badge = NSRect(x: min(max(sel.minX, 2), bounds.maxX - bw - 2), y: by, width: bw, height: bh)
        NSColor.black.withAlphaComponent(0.78).setFill()
        NSBezierPath(roundedRect: badge, xRadius: 5, yRadius: 5).fill()
        (dims as NSString).draw(at: NSPoint(x: badge.minX + 6, y: badge.minY + 3), withAttributes: attrs)
    }

    private func drawHint() {
        let hint = t("Drag to select a region   ·   Esc to cancel")
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: NSColor.white]
        let sz = (hint as NSString).size(withAttributes: attrs)
        let box = NSRect(x: allowed.midX - sz.width / 2 - 14, y: allowed.midY - 16, width: sz.width + 28, height: 32)
        NSColor.black.withAlphaComponent(0.66).setFill()
        NSBezierPath(roundedRect: box, xRadius: 9, yRadius: 9).fill()
        (hint as NSString).draw(at: NSPoint(x: box.minX + 14, y: box.minY + 8), withAttributes: attrs)
    }
}
