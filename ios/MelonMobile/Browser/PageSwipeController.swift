import UIKit
import UIKit.UIGestureRecognizerSubclass
import WebKit
import MelonKit
import SwiftUI

/// Back and forward by swiping anywhere on the page: right goes back, left goes forward, like WebKit's edge swipe but from
/// the whole page. WebKit's own edge swipe stays on and keeps the screen edges; this takes the rest of the page only when
/// the page clearly isn't using the move itself (`PageSwipe.judge` in MelonKit):
///
/// * natively: one finger, a clearly horizontal move that started without resting first (not a long press or a text
///   drag), the step exists, the page isn't zoomed in or scrollable sideways toward the finger, and no sideways overflow
///   scroller (WebKit backs those with their own scroll views) is under the finger;
/// * from the page (`userScript`, every frame): the touched element and its ancestors have no `touch-action` that keeps
///   horizontal pans for the page (`pan-y`, `none`, `pinch-zoom`), no sideways overflow scroller, no range slider, media
///   controls or focused text field, no non-passive `touchmove` listener (below `<body>`), and the page didn't
///   `preventDefault` the touch; a text selection near the finger keeps its handles. The swipe starts tentatively and only
///   moves the page once that report is in (or after `PageSwipe.reportTimeout`), and steps aside if it later says no.
///
/// The page slides away over a picture of the page behind it (taken when it was left), with a chevron when there is no
/// picture; letting go past a third of the width, or flicking, steps with a light haptic, otherwise it springs back. With
/// Reduce Motion the page stays put: a chevron fades in at the side and the step cross-fades.
@MainActor
final class PageSwipeController: NSObject {
    static let messageName = "melonSwipe"

    private weak var webView: WKWebView?
    private let recognizer = PageSwipeRecognizer()
    private var report = PageSwipe.Report()
    private var beganAt: CFTimeInterval = 0
    private var step: PageSwipe.Step?
    private var isMoving = false
    private var shots: [Shot] = []
    private var overlay: Overlay?
    /// The picture left over the page after a step until the page it goes to has committed.
    private var cover: UIView?
    private var coverTimeout: Task<Void, Never>?

    private struct Shot {
        weak var item: WKBackForwardListItem?
        let image: UIImage
    }

    private struct Overlay {
        let preview: UIView
        let dim: UIView
        let shadow: UIView
        let chevron: ChevronView?
        let hasPicture: Bool
    }

    init(webView: WKWebView) {
        self.webView = webView
        super.init()
        recognizer.judge = { [weak self] r in self?.judge(r) ?? .refuse(.unavailable) }
        recognizer.onTouchDown = { [weak self] in self?.report = PageSwipe.Report() }
        recognizer.addTarget(self, action: #selector(handle(_:)))
        recognizer.delegate = self
        recognizer.cancelsTouchesInView = false
        webView.addGestureRecognizer(recognizer)
        // A clearly sideways move goes to the swipe first; the swipe fails at once on anything else, so scrolling
        // doesn't wait on it (see PageSwipeRecognizer).
        webView.scrollView.panGestureRecognizer.require(toFail: recognizer)
        webView.configuration.userContentController.add(MessageProxy(self), contentWorld: .page, name: Self.messageName)
        NotificationCenter.default.addObserver(self, selector: #selector(memoryWarning),
                                               name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
    }

    @objc private func memoryWarning() { shots.removeAll() }

    // MARK: Pictures of pages left behind

    /// Photographs the page on screen for the history item it belongs to (shown behind the page when swiping back to it).
    /// Called when the page is about to be left.
    func captureCurrentPage() {
        guard let wv = webView, wv.window != nil, wv.bounds.width > 0, let item = wv.backForwardList.currentItem else { return }
        let config = WKSnapshotConfiguration()
        config.afterScreenUpdates = false
        wv.takeSnapshot(with: config) { [weak self] image, _ in
            MainActor.assumeIsolated {
                guard let self, let image else { return }
                self.shots.removeAll { $0.item == nil || $0.item === item }
                self.shots.append(Shot(item: item, image: image))
                if self.shots.count > 8 { self.shots.removeFirst(self.shots.count - 8) }
            }
        }
    }

    private func picture(for item: WKBackForwardListItem?) -> UIImage? {
        guard let item else { return nil }
        return shots.last { $0.item === item }?.image
    }

    // MARK: The page's report

    fileprivate func received(_ body: Any) {
        guard let m = body as? [String: Any], let t = m["t"] as? String else { return }
        switch t {
        case "start":
            report.started = true
            if (m["claims"] as? Bool) == true { report.claimed = true }
        case "move": report.moved = true
        case "consumed": report.consumed = true
        default: return
        }
        // A page that speaks up after the swipe started still gets the touch back.
        if isMoving, report.verdict(waited: 0) == .refuse {
            recognizer.abandon()
        }
    }

    // MARK: Deciding

    private func judge(_ r: PageSwipeRecognizer) -> PageSwipe.Judgement {
        guard let wv = webView, wv.superview != nil else { return .refuse(.unavailable) }
        let sv = wv.scrollView
        let minX = -sv.adjustedContentInset.left
        let maxX = sv.contentSize.width - sv.bounds.width + sv.adjustedContentInset.right
        let touch = PageSwipe.Touch(
            startX: r.startInView.x, width: wv.bounds.width, dx: r.translation.x, dy: r.translation.y,
            restedFor: max(0, r.restedFor), touchCount: r.touchCount,
            canGoBack: wv.canGoBack, canGoForward: wv.canGoForward,
            pageScrollsLeft: sv.contentOffset.x > minX + 1, pageScrollsRight: sv.contentOffset.x < maxX - 1,
            isZoomed: sv.zoomScale > sv.minimumZoomScale + 0.01,
            scrollerUnderFinger: r.translation == .zero ? false : sidewaysScroller(at: r.startInView, in: wv),
            edgeSwipeEnabled: wv.allowsBackForwardNavigationGestures)
        return PageSwipe.judge(touch, report: report, waited: beganAt > 0 ? CACurrentMediaTime() - beganAt : 0)
    }

    /// A scroll view inside the page (an overflow area) under the finger that can scroll sideways.
    private func sidewaysScroller(at point: CGPoint, in wv: WKWebView) -> Bool {
        var v = wv.hitTest(point, with: nil)
        while let view = v, view !== wv.scrollView, view !== wv {
            if let s = view as? UIScrollView, s.isScrollEnabled, s.contentSize.width > s.bounds.width + 1 { return true }
            v = view.superview
        }
        return false
    }

    // MARK: Following the finger

    @objc private func handle(_ r: PageSwipeRecognizer) {
        switch r.state {
        case .began:
            beganAt = CACurrentMediaTime()
            step = PageSwipe.step(r.translation.x)
            follow(r)
        case .changed:
            follow(r)
        case .ended:
            guard isMoving, let step, let wv = webView else { return reset() }
            let commit = PageSwipe.shouldCommit(dx: r.translation.x, velocity: r.velocity, width: wv.bounds.width, step: step)
            commit ? self.commit(step, velocity: r.velocity) : springBack(velocity: r.velocity)
        case .cancelled, .failed:
            isMoving ? springBack(velocity: 0) : reset()
        default:
            break
        }
    }

    private func follow(_ r: PageSwipeRecognizer) {
        guard let step else { return }
        if !isMoving {
            // The direction was settled when the swipe began; what's left is the page's word on the touch.
            switch report.verdict(waited: CACurrentMediaTime() - beganAt) {
            case .allow: start(step)
            case .wait: return
            case .refuse: r.abandon(); return
            }
        }
        layout(dx: r.translation.x)
    }

    private var reduceMotion: Bool { UIAccessibility.isReduceMotionEnabled }

    private func start(_ step: PageSwipe.Step) {
        guard let wv = webView, let container = wv.superview else { return }
        removeCover()
        isMoving = true
        let item = step == .back ? wv.backForwardList.backItem : wv.backForwardList.forwardItem
        let image = picture(for: item)
        let bounds = container.bounds

        let preview = UIView(frame: bounds)
        preview.backgroundColor = .systemBackground
        preview.clipsToBounds = true
        preview.isUserInteractionEnabled = false
        if let image {
            let iv = UIImageView(image: image)
            iv.frame = preview.bounds
            iv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            iv.contentMode = .scaleAspectFill
            preview.addSubview(iv)
        } else if let item {
            // No picture of it (the app restarted since, or it was never on screen): a card for the page — its icon,
            // title and site — instead of a blank screen, shown until it has loaded.
            let card = UIHostingController(rootView: SwipePageCard(title: item.title ?? "", url: item.url))
            card.view.backgroundColor = .clear
            card.view.frame = preview.bounds
            card.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            card.view.isUserInteractionEnabled = false
            preview.addSubview(card.view)
        }
        let dim = UIView(frame: bounds)
        dim.backgroundColor = .black
        dim.alpha = 0
        dim.isUserInteractionEnabled = false
        let shadow = UIView(frame: bounds)
        shadow.isUserInteractionEnabled = false
        shadow.layer.shadowPath = UIBezierPath(rect: shadow.bounds).cgPath
        shadow.layer.shadowColor = UIColor.black.cgColor
        shadow.layer.shadowOpacity = 0.22
        shadow.layer.shadowRadius = 12
        // The chevron only where nothing slides (Reduce Motion); otherwise the page card says where the swipe goes.
        let chevron = (reduceMotion || item == nil) ? ChevronView(step: step) : nil

        if reduceMotion {
            // Nothing slides: the picture waits, invisible, to cross-fade in on a step.
            preview.alpha = 0
            container.insertSubview(preview, aboveSubview: wv)
        } else if step == .back {
            container.insertSubview(preview, belowSubview: wv)
            container.insertSubview(dim, aboveSubview: preview)
            container.insertSubview(shadow, belowSubview: wv)
        } else {
            container.insertSubview(dim, aboveSubview: wv)
            container.insertSubview(shadow, aboveSubview: dim)
            container.insertSubview(preview, aboveSubview: shadow)
        }
        if let chevron { container.addSubview(chevron) }
        overlay = Overlay(preview: preview, dim: dim, shadow: shadow, chevron: chevron, hasPicture: image != nil || item != nil)
    }

    private func layout(dx: CGFloat) {
        guard let step, let o = overlay, let wv = webView else { return }
        let w = wv.bounds.width
        let p = PageSwipe.progress(dx: dx, width: w, step: step)
        let armed = PageSwipe.isArmed(dx: dx, width: w, step: step)
        if reduceMotion {
            o.chevron?.place(x: step == .back ? 40 : w - 40, y: wv.bounds.midY)
            o.chevron?.alpha = min(1, p / PageSwipe.commitFraction)
            o.chevron?.setArmed(armed)
            return
        }
        let x = PageSwipe.offset(dx: dx, step: step)
        let parallax = w * PageSwipe.parallax
        if step == .back {
            wv.transform = CGAffineTransform(translationX: x, y: 0)
            o.shadow.transform = wv.transform
            o.preview.transform = CGAffineTransform(translationX: -parallax * (1 - p), y: 0)
            o.dim.alpha = 0.16 * (1 - p)
            o.chevron?.place(x: max(30, x / 2), y: wv.bounds.midY)
        } else {
            o.preview.transform = CGAffineTransform(translationX: w + x, y: 0)
            o.shadow.transform = o.preview.transform
            wv.transform = CGAffineTransform(translationX: x < 0 ? x * PageSwipe.parallax : 0, y: 0)
            o.dim.alpha = 0.16 * p
            o.chevron?.place(x: w - max(30, -x / 2), y: wv.bounds.midY)
        }
        o.chevron?.alpha = min(1, p / 0.12)
        o.chevron?.setArmed(armed)
    }

    private func commit(_ step: PageSwipe.Step, velocity: CGFloat) {
        guard let wv = webView, let o = overlay else { return reset() }
        Haptics.tap()
        // The page being left gets its picture too, for swiping the other way later.
        captureCurrentPage()
        let w = wv.bounds.width
        let finish = { [weak self] in
            guard let self, let wv = self.webView else { return }
            let nav = step == .back ? wv.goBack() : wv.goForward()
            // Keep the picture over the page until the page it goes to has committed.
            wv.transform = .identity
            o.dim.removeFromSuperview()
            o.shadow.removeFromSuperview()
            o.preview.transform = .identity
            o.preview.alpha = 1
            wv.superview?.bringSubviewToFront(o.preview)
            if let chevron = o.chevron {
                if o.hasPicture { chevron.removeFromSuperview() } else { wv.superview?.bringSubviewToFront(chevron) }
            }
            self.overlay = nil
            self.isMoving = false
            self.step = nil
            self.beganAt = 0
            self.cover = o.preview
            self.coverChevron = o.hasPicture ? nil : o.chevron
            self.scheduleCoverTimeout(nav == nil ? 0.35 : 2.5)
        }
        if reduceMotion {
            o.chevron?.setArmed(true)
            UIView.animate(withDuration: o.hasPicture ? 0.18 : 0.01, animations: {
                o.preview.alpha = o.hasPicture ? 1 : 0
                o.chevron?.alpha = 0
            }, completion: { _ in
                o.chevron?.removeFromSuperview()
                finish()
            })
            return
        }
        // The spring picks up the finger's speed: velocity relative to the distance still to go.
        let remaining = max(1, step == .back ? w - wv.transform.tx : o.preview.transform.tx)
        let speed = abs(velocity) / remaining
        let animator = UIViewPropertyAnimator(duration: 0.32, timingParameters: UISpringTimingParameters(
            dampingRatio: 1, initialVelocity: CGVector(dx: min(speed, 8), dy: 0)))
        animator.addAnimations {
            if step == .back {
                wv.transform = CGAffineTransform(translationX: w, y: 0)
                o.shadow.transform = wv.transform
                o.preview.transform = .identity
                o.dim.alpha = 0
                o.chevron?.place(x: w / 2, y: wv.bounds.midY)
            } else {
                o.preview.transform = .identity
                o.shadow.transform = .identity
                wv.transform = CGAffineTransform(translationX: -w * PageSwipe.parallax, y: 0)
                o.dim.alpha = 0.16
                o.chevron?.place(x: w / 2, y: wv.bounds.midY)
            }
            o.chevron?.setArmed(true)
        }
        animator.addCompletion { _ in finish() }
        animator.startAnimation()
    }

    private func springBack(velocity: CGFloat) {
        guard let wv = webView, let o = overlay, let step else { return reset() }
        if reduceMotion {
            UIView.animate(withDuration: 0.15, animations: { o.chevron?.alpha = 0 }, completion: { [weak self] _ in self?.reset() })
            return
        }
        let w = wv.bounds.width
        let animator = UIViewPropertyAnimator(duration: 0.4, dampingRatio: 0.86) {
            wv.transform = .identity
            if step == .back {
                o.shadow.transform = .identity
                o.preview.transform = CGAffineTransform(translationX: -w * PageSwipe.parallax, y: 0)
                o.dim.alpha = 0.16
                o.chevron?.place(x: 30, y: wv.bounds.midY)
            } else {
                o.preview.transform = CGAffineTransform(translationX: w, y: 0)
                o.shadow.transform = o.preview.transform
                o.dim.alpha = 0
                o.chevron?.place(x: w - 30, y: wv.bounds.midY)
            }
            o.chevron?.alpha = 0
        }
        animator.addCompletion { [weak self] _ in self?.reset() }
        animator.startAnimation()
    }

    private func reset() {
        if let o = overlay {
            o.preview.removeFromSuperview()
            o.dim.removeFromSuperview()
            o.shadow.removeFromSuperview()
            o.chevron?.removeFromSuperview()
        }
        overlay = nil
        webView?.transform = .identity
        isMoving = false
        step = nil
        beganAt = 0
    }

    // MARK: The picture left over the page after a step

    private var coverChevron: UIView?

    /// The page committed (or failed, or moved within the document): the picture over it can go.
    func pageNavigated(sameDocument: Bool = false) {
        guard cover != nil else { return }
        if sameDocument {
            // A URL change comes early for a full navigation too; give its commit a moment before taking the picture away.
            scheduleCoverTimeout(0.35)
        } else {
            scheduleCoverTimeout(0.1)
        }
    }

    private func scheduleCoverTimeout(_ seconds: Double) {
        coverTimeout?.cancel()
        coverTimeout = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled else { return }
            self?.fadeCover()
        }
    }

    private func fadeCover() {
        guard let cover else { return }
        let chevron = coverChevron
        self.cover = nil
        coverChevron = nil
        UIView.animate(withDuration: 0.2, animations: {
            cover.alpha = 0
            chevron?.alpha = 0
        }, completion: { _ in
            cover.removeFromSuperview()
            chevron?.removeFromSuperview()
        })
    }

    private func removeCover() {
        coverTimeout?.cancel()
        cover?.removeFromSuperview()
        coverChevron?.removeFromSuperview()
        cover = nil
        coverChevron = nil
    }

    // MARK: The page script

    /// Reports, for each touch, whether the page uses it sideways. Runs in every frame, in the page's world (so it can see
    /// which elements listen for `touchmove`), and only ever reads.
    static let userScript = WKUserScript(source: #"""
    (() => {
      const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.melonSwipe;
      if (!handler) return;
      const post = (m) => { try { handler.postMessage(m); } catch (_) {} };
      const isRoot = (el) => el === document.documentElement || el === document.body;
      // Elements below <body> with a non-passive touchmove listener (one that may cancel the move).
      const movers = new WeakSet();
      const add = EventTarget.prototype.addEventListener;
      const wrapped = function addEventListener(type, listener, options) {
        try {
          if (type === 'touchmove' && listener && this instanceof Element && !isRoot(this)) {
            const passive = typeof options === 'object' && options !== null && options.passive === true;
            if (!passive) movers.add(this);
          }
        } catch (_) {}
        return add.call(this, type, listener, options);
      };
      try {
        Object.defineProperty(wrapped, 'toString', { value: () => add.toString(), configurable: true });
        Object.defineProperty(EventTarget.prototype, 'addEventListener', { value: wrapped, configurable: true, writable: true });
      } catch (_) {}
      const SIDEWAYS = /^(auto|scroll|overlay)$/;
      const claim = (e) => {
        if (e.touches.length > 1) return 'multitouch';
        const t = e.touches[0];
        const sel = document.getSelection && document.getSelection();
        if (t && sel && sel.rangeCount && !sel.isCollapsed) {
          const r = sel.getRangeAt(0).getBoundingClientRect(), m = 44;
          if (t.clientX > r.left - m && t.clientX < r.right + m && t.clientY > r.top - m && t.clientY < r.bottom + m) return 'selection';
        }
        const path = e.composedPath ? e.composedPath() : [e.target];
        for (const node of path) {
          if (!(node instanceof Element)) continue;
          const cs = getComputedStyle(node);
          const ta = cs.touchAction || 'auto';
          if (ta !== 'auto' && ta !== 'manipulation' && !/pan-x|pan-left|pan-right/.test(ta)) return 'touch-action';
          if (isRoot(node)) continue;
          const tag = node.tagName;
          if (tag === 'INPUT' && node.type === 'range') return 'slider';
          if ((tag === 'INPUT' || tag === 'TEXTAREA' || node.isContentEditable) && node === document.activeElement) return 'editing';
          if ((tag === 'VIDEO' || tag === 'AUDIO') && node.controls) return 'media';
          if (SIDEWAYS.test(cs.overflowX) && node.scrollWidth > node.clientWidth + 1) return 'scroller';
          if (movers.has(node)) return 'listener';
        }
        if (window !== window.top) {
          const se = document.scrollingElement;
          if (se && se.scrollWidth > se.clientWidth + 1 && getComputedStyle(se).overflowX !== 'hidden') return 'frame-scroller';
        }
        return '';
      };
      let touch = null;
      const checkConsumed = (e, s) => setTimeout(() => {
        if (e.defaultPrevented && !s.consumed) { s.consumed = true; post({ t: 'consumed' }); }
      }, 0);
      addEventListener('touchstart', (e) => {
        if (e.touches.length === 1) touch = { x: e.touches[0].clientX, y: e.touches[0].clientY, moved: false, consumed: false };
        let why = '';
        try { why = claim(e); } catch (_) {}
        post({ t: 'start', claims: !!why, why });
        if (touch) checkConsumed(e, touch);
      }, { capture: true, passive: true });
      addEventListener('touchmove', (e) => {
        const s = touch, t = e.touches[0];
        if (!s || !t) return;
        const far = Math.hypot(t.clientX - s.x, t.clientY - s.y) >= 12;
        // After every listener has run: whether one of them cancelled it.
        setTimeout(() => {
          if (e.defaultPrevented && !s.consumed) { s.consumed = true; post({ t: 'consumed' }); }
          if (far && !s.moved) { s.moved = true; post({ t: 'move' }); }
        }, 0);
      }, { capture: true, passive: true });
    })();
    """#, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: .page)
}

extension PageSwipeController: UIGestureRecognizerDelegate {
    /// Alongside WebKit's own touch, tap and highlight recognizers (they fail on movement anyway), but never alongside a
    /// scroll view's pan: the page scrolling and the swipe are one or the other.
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
        !(other.view is UIScrollView && other is UIPanGestureRecognizer) && !(other is UIScreenEdgePanGestureRecognizer)
    }
}

/// Holds the controller weakly (the content controller keeps its handlers for the web view's life).
private final class MessageProxy: NSObject, WKScriptMessageHandler {
    weak var target: PageSwipeController?
    init(_ target: PageSwipeController) { self.target = target }

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        let body = message.body
        MainActor.assumeIsolated { target?.received(body) }
    }
}

/// One-finger horizontal tracking that fails the moment `judge` says no, so the scroll view (which waits on it) isn't
/// held up: on touch down when the swipe can't happen at all, otherwise as soon as the finger has moved far enough to
/// tell the direction.
final class PageSwipeRecognizer: UIGestureRecognizer {
    var judge: ((PageSwipeRecognizer) -> PageSwipe.Judgement)?
    var onTouchDown: (() -> Void)?
    /// Where the touch began, in window coordinates (the web view itself moves during the swipe, so its own coordinates
    /// would chase the finger), and in the view's coordinates at that moment (for hit testing).
    private(set) var start: CGPoint = .zero
    private(set) var startInView: CGPoint = .zero
    private(set) var translation: CGPoint = .zero
    /// Horizontal velocity at release, points per second.
    private(set) var velocity: CGFloat = 0
    /// Seconds from touch down until the finger first moved far enough to judge; -1 until then.
    private(set) var restedFor: Double = -1
    private(set) var touchCount = 0
    private var tracked: UITouch?
    private var downTime: TimeInterval = 0
    private var samples: [(t: TimeInterval, x: CGFloat)] = []

    /// Gives the touch back (to the page) mid-swipe.
    func abandon() {
        if state == .began || state == .changed { state = .cancelled } else if state == .possible { state = .failed }
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        if tracked != nil || touches.count > 1 {
            touchCount = max(2, event.allTouches?.count ?? 2)
            abandon()
            return
        }
        guard let t = touches.first else { return }
        tracked = t
        touchCount = 1
        start = t.location(in: nil)
        startInView = t.location(in: view)
        translation = .zero
        restedFor = -1
        downTime = t.timestamp
        samples = [(t.timestamp, start.x)]
        onTouchDown?()
        if case .refuse = judge?(self) { state = .failed }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let t = tracked, touches.contains(t) else { return }
        let p = t.location(in: nil)
        translation = CGPoint(x: p.x - start.x, y: p.y - start.y)
        if restedFor < 0, hypot(translation.x, translation.y) >= PageSwipe.decisionDistance { restedFor = t.timestamp - downTime }
        samples.append((t.timestamp, p.x))
        samples.removeAll { t.timestamp - $0.t > 0.1 }
        switch state {
        case .possible:
            switch judge?(self) ?? .refuse(.unavailable) {
            case .undecided: break
            case .refuse: state = .failed
            case .take, .wait: state = .began
            }
        case .began, .changed:
            state = .changed
        default:
            break
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let t = tracked, touches.contains(t) else { return }
        // Only the last tenth of a second counts: a finger that stopped before lifting has no speed.
        samples.removeAll { t.timestamp - $0.t > 0.1 }
        if let first = samples.first, t.timestamp - first.t > 0.005 {
            velocity = (t.location(in: nil).x - first.x) / CGFloat(t.timestamp - first.t)
        } else {
            velocity = 0
        }
        state = (state == .began || state == .changed) ? .ended : .failed
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        state = (state == .began || state == .changed) ? .cancelled : .failed
    }

    override func reset() {
        super.reset()
        tracked = nil
        samples = []
        touchCount = 0
    }
}

/// The arrow shown where the page behind would be when there is no picture of it (and, with Reduce Motion, instead of
/// sliding): a small circle that fills with the tint once letting go would step.
private final class ChevronView: UIView {
    private let icon = UIImageView()
    private var armed = false

    init(step: PageSwipe.Step) {
        super.init(frame: CGRect(x: 0, y: 0, width: 44, height: 44))
        isUserInteractionEnabled = false
        alpha = 0
        layer.cornerRadius = 22
        backgroundColor = .secondarySystemBackground
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = 0.12
        layer.shadowRadius = 8
        layer.shadowOffset = CGSize(width: 0, height: 2)
        icon.image = UIImage(systemName: step == .back ? "chevron.backward" : "chevron.forward",
                             withConfiguration: UIImage.SymbolConfiguration(pointSize: 18, weight: .bold))
        icon.tintColor = .label
        icon.contentMode = .center
        icon.frame = bounds
        addSubview(icon)
    }

    required init?(coder: NSCoder) { fatalError() }

    func place(x: CGFloat, y: CGFloat) { center = CGPoint(x: x, y: y) }

    func setArmed(_ on: Bool) {
        guard on != armed else { return }
        armed = on
        UIView.animate(withDuration: 0.16) {
            self.backgroundColor = on ? .label : .secondarySystemBackground
            self.icon.tintColor = on ? .systemBackground : .label
            self.transform = on ? CGAffineTransform(scaleX: 1.12, y: 1.12) : .identity
        }
    }
}

/// What a swipe shows of a page it has no picture of: its icon, title and site, on a quiet surface.
private struct SwipePageCard: View {
    let title: String
    let url: URL

    var body: some View {
        ZStack {
            Color(uiColor: .secondarySystemBackground)
            VStack(spacing: 14) {
                Favicon(url: url, size: 30)
                    .frame(width: 64, height: 64)
                    .background(Color(uiColor: .systemBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .shadow(color: .black.opacity(0.08), radius: 10, y: 3)
                VStack(spacing: 4) {
                    if !title.isEmpty {
                        Text(title)
                            .font(.headline)
                            .multilineTextAlignment(.center)
                            .lineLimit(2)
                    }
                    Text(url.host() ?? url.absoluteString)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 32)
            }
        }
        .ignoresSafeArea()
    }
}
