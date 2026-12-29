import SwiftUI
import UIKit
import MelonKit

/// What the home screen's watermelon and its backdrop share: where the logo is, how far it's being dragged, and the
/// seeds and juice it throws. Read every frame by the backdrop's canvas, so it's a plain object, not observed state.
@MainActor
final class MelonHeroField {
    struct Particle {
        enum Kind { case seed, drop }
        var kind: Kind
        var origin: CGPoint      // global coordinates
        var velocity: CGVector   // points per second
        var born: TimeInterval
        var life: TimeInterval
        var size: CGFloat
        var spin: Double
    }
    struct Ripple { var origin: CGPoint; var born: TimeInterval; var strength: CGFloat }

    var logoCenter: CGPoint = .zero
    var drag: CGSize = .zero
    /// `drag`, eased toward each frame so the backdrop follows the finger smoothly.
    var smoothedDrag: CGSize = .zero
    var particles: [Particle] = []
    var ripples: [Ripple] = []

    func burst(count: Int, speed: ClosedRange<CGFloat>, toward direction: CGVector? = nil, now: TimeInterval = Date.timeIntervalSinceReferenceDate) {
        particles.removeAll { now - $0.born > $0.life }
        for _ in 0..<count {
            let angle: CGFloat
            if let d = direction, d.dx != 0 || d.dy != 0 {
                angle = atan2(d.dy, d.dx) + .random(in: -0.7...0.7)
            } else {
                angle = .random(in: -.pi...0) + .random(in: -0.35...0.35)  // mostly upward, like a splash
            }
            let v = CGFloat.random(in: speed)
            let kind: Particle.Kind = Int.random(in: 0..<5) < 2 ? .seed : .drop
            particles.append(Particle(kind: kind, origin: logoCenter,
                                      velocity: CGVector(dx: cos(angle) * v, dy: sin(angle) * v),
                                      born: now, life: .random(in: 0.9...1.5),
                                      size: kind == .seed ? .random(in: 7...11) : .random(in: 3...7),
                                      spin: .random(in: -9...9)))
        }
        ripples.removeAll { now - $0.born > 1.2 }
        ripples.append(Ripple(origin: logoCenter, born: now, strength: min(1, CGFloat(count) / 24)))
    }
}

// MARK: - Backdrop

/// The home screen's living backdrop: a slow watermelon-colored mesh (flesh, rind, cream) that leans toward the logo
/// while it's dragged, seeds drifting up through it, and the splash of seeds and juice when the logo is tapped.
struct MelonHeroBackdrop: View {
    let field: MelonHeroField
    var paused: Bool
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var origin: CGPoint = .zero

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 60, paused: paused || reduceMotion)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate
            let still = reduceMotion
            ZStack {
                MeshGradient(width: 3, height: 3, points: meshPoints(t: still ? 0 : t), colors: palette)
                Canvas { ctx, size in
                    drawSeeds(&ctx, size: size, t: still ? 0 : t)
                    drawRipples(&ctx, t: t)
                    drawParticles(&ctx, t: t)
                }
            }
        }
        .ignoresSafeArea()
        .onGeometryChange(for: CGPoint.self) { $0.frame(in: .global).origin } action: { origin = $0 }
        .accessibilityHidden(true)
    }

    private var dark: Bool { scheme == .dark }

    private var palette: [Color] {
        let flesh = dark ? Color(red: 0.27, green: 0.06, blue: 0.09) : Color(red: 1.0, green: 0.80, blue: 0.81)
        let blush = dark ? Color(red: 0.17, green: 0.05, blue: 0.07) : Color(red: 1.0, green: 0.93, blue: 0.92)
        let cream = dark ? Color(red: 0.07, green: 0.06, blue: 0.06) : Color(red: 1.0, green: 0.985, blue: 0.96)
        let rind = dark ? Color(red: 0.04, green: 0.15, blue: 0.08) : Color(red: 0.80, green: 0.94, blue: 0.83)
        let mint = dark ? Color(red: 0.05, green: 0.10, blue: 0.07) : Color(red: 0.93, green: 0.98, blue: 0.93)
        return [blush, flesh, blush,
                cream, flesh, cream,
                mint, rind, mint]
    }

    private func meshPoints(t: TimeInterval) -> [SIMD2<Float>] {
        // Ease the shared drag so the mesh glides after the finger rather than snapping.
        field.smoothedDrag.width += (field.drag.width - field.smoothedDrag.width) * 0.12
        field.smoothedDrag.height += (field.drag.height - field.smoothedDrag.height) * 0.12
        let dx = Float(field.smoothedDrag.width / 900), dy = Float(field.smoothedDrag.height / 1400)
        func w(_ speed: Double, _ phase: Double, _ amp: Float) -> Float { Float(sin(t * speed + phase)) * amp }
        return [
            [0, 0], [0.5 + w(0.31, 0, 0.18), 0], [1, 0],
            [0, 0.42 + w(0.27, 1, 0.1)], [0.5 + w(0.23, 2, 0.12) + dx, 0.36 + w(0.29, 3, 0.08) + dy], [1, 0.5 + w(0.21, 4, 0.1)],
            [0, 1], [0.5 + w(0.25, 5, 0.2), 1], [1, 1],
        ]
    }

    /// Seeds drifting up the screen, swaying, parallaxed against the logo's drag.
    private func drawSeeds(_ ctx: inout GraphicsContext, size: CGSize, t: TimeInterval) {
        let color = dark ? Color.white.opacity(0.07) : Color(red: 0.25, green: 0.08, blue: 0.08).opacity(0.075)
        for i in 0..<18 {
            let r = { (k: Int) -> Double in
                let x = sin(Double(i * 97 + k * 31) * 12.9898) * 43758.5453
                return x - x.rounded(.down)
            }
            let depth = 0.4 + r(1) * 0.8
            let travel = size.height + 60
            let y = size.height + 30 - CGFloat((r(2) * Double(travel) + t * (6 + 10 * depth)).truncatingRemainder(dividingBy: Double(travel)))
            let x = CGFloat(r(3)) * size.width + CGFloat(sin(t * (0.3 + r(4) * 0.4) + r(5) * 6)) * 16
                + field.smoothedDrag.width * CGFloat(depth) * -0.08
            let s = CGFloat(5 + depth * 6)
            var c = ctx
            c.translateBy(x: x, y: y + field.smoothedDrag.height * CGFloat(depth) * -0.06)
            c.rotate(by: .radians(sin(t * 0.5 + r(6) * 6) * 0.7))
            c.fill(Self.seed(size: s), with: .color(color))
        }
    }

    private func drawRipples(_ ctx: inout GraphicsContext, t: TimeInterval) {
        for ripple in field.ripples {
            let age = t - ripple.born
            guard age >= 0, age < 1.1 else { continue }
            let p = age / 1.1
            let radius = 60 + CGFloat(p) * 260 * (0.6 + ripple.strength * 0.4)
            let center = CGPoint(x: ripple.origin.x - origin.x, y: ripple.origin.y - origin.y)
            let ring = Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
            let tint = dark ? Color(red: 1, green: 0.42, blue: 0.45) : Color(red: 0.95, green: 0.3, blue: 0.35)
            ctx.stroke(ring, with: .color(tint.opacity((1 - p) * 0.35)), lineWidth: 2 + CGFloat(1 - p) * 6)
        }
    }

    private func drawParticles(_ ctx: inout GraphicsContext, t: TimeInterval) {
        let gravity: CGFloat = 1100
        let seedColor = dark ? Color(red: 0.12, green: 0.08, blue: 0.08) : Color(red: 0.1, green: 0.07, blue: 0.07)
        let juice = Color(red: 0.96, green: 0.27, blue: 0.33)
        for p in field.particles {
            let age = t - p.born
            guard age >= 0, age < p.life else { continue }
            let a = CGFloat(age)
            let x = p.origin.x - origin.x + p.velocity.dx * a
            let y = p.origin.y - origin.y + p.velocity.dy * a + 0.5 * gravity * a * a
            let fade = min(1, (p.life - age) / (p.life * 0.4))
            var c = ctx
            c.opacity = fade
            c.translateBy(x: x, y: y)
            switch p.kind {
            case .seed:
                let vy = p.velocity.dy + gravity * a
                c.rotate(by: .radians(atan2(vy, p.velocity.dx) + .pi / 2 + p.spin * age * 0.15))
                c.fill(Self.seed(size: p.size), with: .color(seedColor))
                c.fill(Path(ellipseIn: CGRect(x: -p.size * 0.12, y: -p.size * 0.28, width: p.size * 0.16, height: p.size * 0.3)),
                       with: .color(.white.opacity(0.5)))
            case .drop:
                let r = p.size * (1 - CGFloat(age / p.life) * 0.4)
                c.fill(Path(ellipseIn: CGRect(x: -r, y: -r, width: r * 2, height: r * 2)), with: .color(juice.opacity(0.85)))
                c.fill(Path(ellipseIn: CGRect(x: -r * 0.45, y: -r * 0.55, width: r * 0.6, height: r * 0.5)), with: .color(.white.opacity(0.55)))
            }
        }
    }

    /// A watermelon seed: a teardrop pointing up, `size` tall.
    static func seed(size: CGFloat) -> Path {
        let h = size / 2, w = size * 0.36
        var p = Path()
        p.move(to: CGPoint(x: 0, y: -h))
        p.addCurve(to: CGPoint(x: 0, y: h), control1: CGPoint(x: w * 0.6, y: -h * 0.4), control2: CGPoint(x: w * 1.5, y: h))
        p.addCurve(to: CGPoint(x: 0, y: -h), control1: CGPoint(x: -w * 1.5, y: h), control2: CGPoint(x: -w * 0.6, y: -h * 0.4))
        return p
    }
}

// MARK: - The watermelon

/// The home screen's watermelon. It floats; drag it and it tilts and leans after your finger, then springs home; tap it
/// and it squishes and splashes seeds and juice; tap it quickly a few times and it does a flip.
struct MelonHeroLogo: View {
    let field: MelonHeroField
    var size: CGFloat = 120
    var paused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var offset: CGSize = .zero
    @State private var pressed = false
    @State private var squash: CGFloat = 1
    @State private var spin: Double = 0
    @State private var taps: [Date] = []
    @State private var hint = false

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 60, paused: paused || reduceMotion)) { timeline in
            let t = reduceMotion ? 0 : timeline.date.timeIntervalSinceReferenceDate
            let bob = CGFloat(sin(t * 1.7)) * 5
            let sway = sin(t * 1.1) * 2.5
            ZStack {
                // Ground shadow: shrinks as the melon floats up or is lifted away.
                Ellipse()
                    .fill(.black.opacity(0.16))
                    .frame(width: size * 0.62, height: size * 0.11)
                    .blur(radius: 7)
                    .scaleEffect(1 - (bob + 5) / 60 - min(0.3, hypot(offset.width, offset.height) / 500))
                    .offset(x: offset.width * 0.4, y: size * 0.52)
                Image("MelonHero")
                    .resizable()
                    .interpolation(.high)
                    .frame(width: size, height: size)
                    .scaleEffect(x: (pressed ? 0.94 : 1) / squash, y: (pressed ? 0.94 : 1) * squash, anchor: .bottom)
                    .rotation3DEffect(.degrees(Double(offset.width) / 3.2), axis: (x: 0, y: 1, z: 0), perspective: 0.6)
                    .rotation3DEffect(.degrees(Double(-offset.height) / 3.2), axis: (x: 1, y: 0, z: 0), perspective: 0.6)
                    .rotation3DEffect(.degrees(spin), axis: (x: 0, y: 1, z: 0), perspective: 0.5)
                    .rotationEffect(.degrees(sway + Double(offset.width) / 12))
                    .offset(x: offset.width, y: offset.height + bob)
                    .shadow(color: Color(red: 0.95, green: 0.25, blue: 0.3).opacity(pressed ? 0.45 : 0.22), radius: pressed ? 26 : 18, y: 6)
            }
        }
        .frame(width: size * 1.3, height: size * 1.25)
        .contentShape(.rect)
        .onGeometryChange(for: CGPoint.self) { proxy in
            let f = proxy.frame(in: .global)
            return CGPoint(x: f.midX, y: f.midY)
        } action: { field.logoCenter = $0 }
        .gesture(
            DragGesture(minimumDistance: 0, coordinateSpace: .local)
                .onChanged { value in
                    if !pressed {
                        withAnimation(.spring(response: 0.2, dampingFraction: 0.6)) { pressed = true }
                        UIImpactFeedbackGenerator(style: .soft).impactOccurred()
                    }
                    let o = CGSize(width: rubber(value.translation.width), height: rubber(value.translation.height))
                    offset = o
                    field.drag = o
                }
                .onEnded { value in
                    let moved = hypot(value.translation.width, value.translation.height)
                    withAnimation(.spring(response: 0.3, dampingFraction: 0.55)) { pressed = false }
                    field.drag = .zero
                    if moved < 10 {
                        tap()
                    } else {
                        fling(velocity: value.velocity)
                    }
                    withAnimation(.interpolatingSpring(stiffness: 160, damping: 9)) { offset = .zero }
                }
        )
        .accessibilityElement()
        .accessibilityLabel("Melon")
        .accessibilityAddTraits(.isButton)
        .accessibilityHint(L("Squishes the watermelon"))
        .accessibilityAction { tap() }
        // It is dragged about: offsets stay as the finger moves in every language.
        .environment(\.layoutDirection, .leftToRight)
    }

    /// The farther you pull, the harder it pulls back.
    private func rubber(_ d: CGFloat) -> CGFloat { d / (1 + abs(d) / 160) }

    private func tap() {
        let now = Date()
        taps = taps.filter { now.timeIntervalSince($0) < 1.6 } + [now]
        withAnimation(.spring(response: 0.12, dampingFraction: 0.5)) { squash = 0.78 }
        withAnimation(.spring(response: 0.42, dampingFraction: 0.32).delay(0.1)) { squash = 1 }
        if taps.count >= 4 {
            taps = []
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            withAnimation(.spring(response: 0.9, dampingFraction: 0.62)) { spin += 360 }
            if !reduceMotion { field.burst(count: 40, speed: 380...820) }
        } else {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred(intensity: 0.6 + CGFloat(taps.count) * 0.12)
            if !reduceMotion { field.burst(count: 14 + taps.count * 5, speed: 260...560) }
        }
    }

    private func fling(velocity: CGSize) {
        let speed = hypot(velocity.width, velocity.height)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        guard speed > 250, !reduceMotion else { return }
        // Seeds fly off the way it was thrown.
        field.burst(count: Int(min(30, 6 + speed / 120)), speed: 220...min(900, 300 + speed * 0.35),
                    toward: CGVector(dx: velocity.width, dy: velocity.height))
    }
}
