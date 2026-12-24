// Reports, for each touch, whether the page uses it sideways (PageSwipe in MelonKit decides with it). Runs at document
// start in every frame, in the page's world (so it can see which elements listen for `touchmove`), and only ever reads.
// Shared by the iPhone and Android apps: the app calls it with its own way to post a message.
(function (post) {
  if (!post) return;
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
})
