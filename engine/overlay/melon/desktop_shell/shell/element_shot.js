// Screenshot ▸ Element, the part that runs in the page (macOS ScreenshotCapture.swift, Windows/Linux capture.cc).
// Edit this file, then run `node tooling/gen-element-shot.mjs`; `node tooling/test-element-shot.mjs` checks the pixels.
//
// window.__melonShot.step() is polled by the app until {cancel} or {done}:
//   {wait: ms}                              ask again after ms
//   {tile: {sx,sy,sw,sh,dx,dy,vw}}          take a picture of the page now, keep the part sx,sy,sw,sh of it (vw = the
//                                           picture's width in the same units) and put it at dx,dy of the result
// The picture is always of what is on screen (nothing is re-laid out), and an element that doesn't fit is brought into
// view part by part, scrolling whatever scrolls around it.
(function () {
  if (window.__melonShot) window.__melonShot.cancel();

  var MAX_W = 8000, MAX_H = 16000, MAX_TILES = 60, SETTLE = 180;
  var phase = 'pick', target = null, last = null, hover = null, raf = 0, watchdog = 0;
  var docs = [], shields = [], restores = [], styles = [];
  var size = null, tx = 0, ty = 0, rowBottom = 0, tiles = 0, single = false;

  var box = document.createElement('div');
  box.setAttribute('popover', 'manual');
  box.style.cssText = 'all:initial;position:fixed;inset:auto;margin:0;padding:0;z-index:2147483647;pointer-events:none;' +
    'box-sizing:border-box;border:2px solid #0a84ff;background:rgba(10,132,255,.16);border-radius:3px;' +
    'box-shadow:0 0 0 2000px rgba(0,0,0,.12);overflow:visible;display:block;left:0;top:0;width:0;height:0';

  // MARK: geometry (top document's layout viewport coordinates)

  function frameOf(el) {
    try { return el.ownerDocument.defaultView.frameElement; } catch (e) { return null; }
  }
  function parentOf(el) {
    if (el.assignedSlot) return el.assignedSlot;
    if (el.parentElement) return el.parentElement;
    var root = el.getRootNode();
    return root && root.host ? root.host : frameOf(el);
  }
  function contentOrigin(frame) {
    var r = frame.getBoundingClientRect(), cs = frame.ownerDocument.defaultView.getComputedStyle(frame);
    return { x: r.left + frame.clientLeft + parseFloat(cs.paddingLeft), y: r.top + frame.clientTop + parseFloat(cs.paddingTop) };
  }
  function rectOf(el) {
    var r = el.getBoundingClientRect(), l = r.left, t = r.top;
    for (var f = frameOf(el); f; f = frameOf(f)) { var o = contentOrigin(f); l += o.x; t += o.y; }
    return { l: l, t: t, r: l + r.width, b: t + r.height };
  }
  function intersect(a, b) {
    return { l: Math.max(a.l, b.l), t: Math.max(a.t, b.t), r: Math.min(a.r, b.r), b: Math.min(a.b, b.b) };
  }
  function viewport() {
    var v = window.visualViewport, root = document.documentElement;
    var whole = { l: 0, t: 0, r: root.clientWidth || window.innerWidth, b: root.clientHeight || window.innerHeight };
    if (!v) return whole;
    return intersect(whole, { l: v.offsetLeft, t: v.offsetTop, r: v.offsetLeft + v.width, b: v.offsetTop + v.height });
  }
  function scaleOf(el) {
    var w = el.offsetWidth;
    var s = w ? el.getBoundingClientRect().width / w : 1;
    return Math.abs(s - 1) < 0.02 || !s ? 1 : s;
  }
  function paddingBox(el) {
    var r = rectOf(el), s = scaleOf(el);
    var l = r.l + el.clientLeft * s, t = r.t + el.clientTop * s;
    return { l: l, t: t, r: l + el.clientWidth * s, b: t + el.clientHeight * s };
  }
  function styleOf(el) { return el.ownerDocument.defaultView.getComputedStyle(el); }
  function isPageRoot(el) { return el === el.ownerDocument.documentElement || el === el.ownerDocument.body; }

  // The part of `el` that isn't cut off by the window or by a box that clips what overflows it.
  function visibleRect(el) {
    var rect = intersect(rectOf(el), viewport());
    var position = styleOf(el).position, escape = position === 'absolute' || position === 'fixed' ? position : '';
    for (var a = parentOf(el), child = el; a; child = a, a = parentOf(a)) {
      if (child.ownerDocument !== a.ownerDocument) {   // out of a frame: its content box clips
        rect = intersect(rect, paddingBox(a));
        escape = '';
      }
      var cs = styleOf(a);
      var holds = cs.transform !== 'none' || cs.filter !== 'none' || cs.perspective !== 'none' ||
        /paint|strict|content/.test(cs.contain) || (escape === 'absolute' && cs.position !== 'static');
      if (escape && !holds) continue;
      escape = cs.position === 'absolute' || cs.position === 'fixed' ? cs.position : '';
      if (!isPageRoot(a) && cs.display !== 'contents') {
        var p = paddingBox(a);
        if (cs.overflowX !== 'visible') { rect.l = Math.max(rect.l, p.l); rect.r = Math.min(rect.r, p.r); }
        if (cs.overflowY !== 'visible') { rect.t = Math.max(rect.t, p.t); rect.b = Math.min(rect.b, p.b); }
      }
    }
    return rect;
  }

  // MARK: picking

  function hit(doc, x, y) {
    var el = doc.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      var inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (el && /^I?FRAME$/.test(el.tagName)) {
      var d = null;
      try { d = el.contentDocument; } catch (e) {}
      if (d && d.documentElement) {
        var r = el.getBoundingClientRect(), cs = styleOf(el);
        var deep = hit(d, x - r.left - el.clientLeft - parseFloat(cs.paddingLeft), y - r.top - el.clientTop - parseFloat(cs.paddingTop));
        if (deep) return deep;
      }
    }
    return el;
  }
  // Frames of other sites would swallow the pointer (and a click would go into them): while picking they are made
  // click-through, and counted again for the hit test.
  function hitTest(x, y) {
    shields.forEach(function (s) { s.disabled = true; });
    var el = hit(document, x, y);
    shields.forEach(function (s) { s.disabled = false; });
    return el;
  }
  function draw() {
    raf = 0;
    if (phase !== 'pick' || !last) return;
    var el = hitTest(last.x, last.y);
    if (!el || el === box) return;
    hover = el;
    var r = visibleRect(el);
    box.style.left = r.l + 'px'; box.style.top = r.t + 'px';
    box.style.width = Math.max(0, r.r - r.l) + 'px'; box.style.height = Math.max(0, r.b - r.t) + 'px';
  }
  function redraw() { if (!raf) raf = requestAnimationFrame(draw); }
  function pointIn(e) {
    var x = e.clientX, y = e.clientY;
    var view = e.view || window;
    try {
      for (var f = view.frameElement; f; f = frameOf(f)) { var o = contentOrigin(f); x += o.x; y += o.y; }
    } catch (err) {}
    return { x: x, y: y };
  }
  function swallow(e) { e.preventDefault(); e.stopImmediatePropagation(); }
  function choose(e) {
    if (phase !== 'pick') return;
    last = pointIn(e);
    var el = hitTest(last.x, last.y);   // at the click, not the last move: the page may have scrolled under the pointer
    if (!el) return;
    target = el;
    phase = 'prepare';
    box.remove();
    // The click that follows this release must not reach the page either.
    setTimeout(unlisten, 60);
  }
  var handlers = {
    pointermove: function (e) { last = pointIn(e); redraw(); },
    pointerdown: swallow, mousedown: swallow, mouseup: swallow, dblclick: swallow, auxclick: swallow,
    touchstart: swallow, contextmenu: swallow,
    pointerup: function (e) { swallow(e); if (e.button === 0) choose(e); },
    click: function (e) { swallow(e); if (e.detail > 0) choose(e); },
    scroll: redraw,
    keydown: function (e) { if (e.key === 'Escape') { swallow(e); cancel(); } }
  };
  function listen(win) {
    for (var type in handlers) win.addEventListener(type, handlers[type], { capture: true, passive: false });
  }
  function unlisten() {
    docs.forEach(function (d) {
      var win = d.defaultView;
      if (win) for (var type in handlers) win.removeEventListener(type, handlers[type], true);
    });
    removeShields();
  }
  // A constructed sheet: the page's Content-Security-Policy refuses added <style> elements on many sites.
  function addStyle(doc, css) {
    var sheet = new doc.defaultView.CSSStyleSheet();
    sheet.replaceSync(css);
    doc.adoptedStyleSheets = Array.from(doc.adoptedStyleSheets).concat(sheet);
    styles.push({ doc: doc, sheet: sheet });
    return sheet;
  }
  function removeStyle(sheet) {
    styles = styles.filter(function (s) {
      if (s.sheet !== sheet) return true;
      s.doc.adoptedStyleSheets = Array.from(s.doc.adoptedStyleSheets).filter(function (x) { return x !== sheet; });
      return false;
    });
  }
  function removeShields() {
    shields.forEach(removeStyle);
    shields = [];
  }
  function setUp(doc) {
    docs.push(doc);
    listen(doc.defaultView);
    var other = false;
    Array.prototype.forEach.call(doc.querySelectorAll('iframe,frame'), function (f) {
      var d = null;
      try { d = f.contentDocument; } catch (e) {}
      if (d && d.documentElement && d.defaultView) setUp(d);
      else { f.setAttribute('data-melon-shield', ''); other = true; }
    });
    if (other) shields.push(addStyle(doc, '[data-melon-shield]{pointer-events:none!important}'));
  }

  // MARK: capturing

  function set(el, property, value) {
    var was = el.style.getPropertyValue(property), priority = el.style.getPropertyPriority(property);
    el.style.setProperty(property, value, 'important');
    restores.push(function () {
      if (was) el.style.setProperty(property, was, priority);
      else el.style.removeProperty(property);
    });
  }
  function isWithin(el, ancestor) {
    for (var a = el; a; a = parentOf(a)) if (a === ancestor) return true;
    return false;
  }
  function pinned(el) {
    var p = styleOf(el).position;
    return p === 'fixed' || p === 'sticky';
  }
  // Headers, bars and floating buttons that are painted over the element where it shows now.
  function hideCovering() {
    var v = visibleRect(target), doc = target.ownerDocument, covering = [];
    var frame = frameOf(target), o = frame ? contentOrigin(frame) : { x: 0, y: 0 };
    for (var i = 0; i < 5; i++) {
      for (var j = 0; j < 5; j++) {
        var x = v.l + (v.r - v.l) * (i * 0.2475 + 0.005) - o.x, y = v.t + (v.b - v.t) * (j * 0.2475 + 0.005) - o.y;
        var stack = doc.elementsFromPoint(x, y);
        for (var k = 0; k < stack.length && !isWithin(stack[k], target); k++) {
          for (var a = stack[k]; a && !isWithin(target, a); a = parentOf(a)) {
            if (pinned(a) && covering.indexOf(a) < 0) covering.push(a);
          }
        }
      }
    }
    covering.forEach(function (el) { set(el, 'visibility', 'hidden'); });
  }
  // Scrolling would carry every pinned bar over one part or another, and repeat the element's own in every part.
  function unpinAll() {
    Array.prototype.forEach.call(target.ownerDocument.querySelectorAll('*'), function (el) {
      var cs = styleOf(el);
      if (cs.position !== 'fixed' && cs.position !== 'sticky') return;
      if (isWithin(target, el)) return;                         // holds the element
      if (isWithin(el, target)) {                               // a part of it: back to its own place
        if (cs.position === 'sticky') {
          set(el, 'position', 'relative');
          ['top', 'left', 'right', 'bottom'].forEach(function (p) { set(el, p, 'auto'); });
        }
      } else if (!(parseInt(cs.zIndex, 10) < 0)) {              // a backdrop behind the page stays
        set(el, 'visibility', 'hidden');
      }
    });
  }
  function scrollers() {
    var list = [];
    for (var a = parentOf(target); a; a = parentOf(a)) {
      var page = a === a.ownerDocument.scrollingElement;
      if (a === a.ownerDocument.body && !page) continue;
      var cs = styleOf(a);
      var y = a.scrollHeight > a.clientHeight + 1 && (page || /auto|scroll|overlay/.test(cs.overflowY));
      var x = a.scrollWidth > a.clientWidth + 1 && (page || /auto|scroll|overlay/.test(cs.overflowX));
      if (x || y) list.push({ el: a, x: x, y: y, page: page, left: a.scrollLeft, top: a.scrollTop });
    }
    return list;
  }
  // Pinch-zoomed, scrolling the page doesn't move the zoomed view over it; scrollIntoView does both.
  function zoomed() { return !!window.visualViewport && window.visualViewport.scale > 1.01; }
  function pan(x, y) {
    var mark = document.createElement('div');
    mark.style.cssText = 'all:initial;position:absolute;width:1px;height:1px;left:' + (x + window.scrollX) + 'px;top:' + (y + window.scrollY) + 'px';
    document.documentElement.appendChild(mark);
    mark.scrollIntoView({ block: 'start', inline: 'start', behavior: 'instant' });
    mark.remove();
  }
  // Brings the point (px,py) of the element to the top-left of what shows, innermost scroller first.
  function seek(px, py) {
    scrollers().forEach(function (s) {
      var r = rectOf(target), c, k = 1;
      if (s.page) {
        c = s.el === document.scrollingElement ? viewport() : paddingBox(frameOf(s.el));
      } else {
        c = paddingBox(s.el);
        k = scaleOf(s.el);
      }
      if (s.y) s.el.scrollTo({ top: s.el.scrollTop + (r.t + py - c.t) / k, behavior: 'instant' });
      if (s.x) s.el.scrollTo({ left: s.el.scrollLeft + (r.l + px - c.l) / k, behavior: 'instant' });
    });
    if (zoomed()) { var r = rectOf(target); pan(r.l + px, r.t + py); }
  }
  function prepare() {
    var r = rectOf(target), v = visibleRect(target);
    size = { w: Math.min(r.r - r.l, MAX_W), h: Math.min(r.b - r.t, MAX_H) };
    single = v.l - r.l < 0.75 && v.t - r.t < 0.75 && r.r - v.r < 0.75 && r.b - v.b < 0.75;
    if (single) {
      hideCovering();
    } else {
      if (zoomed()) {   // put back last: after the scrollers
        var vx = window.visualViewport.pageLeft, vy = window.visualViewport.pageTop;
        restores.push(function () { pan(vx - window.scrollX, vy - window.scrollY); });
      }
      scrollers().forEach(function (s) {
        restores.push(function () { s.el.scrollTo({ left: s.left, top: s.top, behavior: 'instant' }); });
      });
      unpinAll();
      // No smooth or snapping scroll, no scrollbars in the parts, no hover highlight following the pointer.
      docs.forEach(function (d) {
        addStyle(d, '*{scroll-behavior:auto!important;scroll-snap-type:none!important;' +
          'scrollbar-color:transparent transparent!important;pointer-events:none!important}');
      });
      tx = 0; ty = 0; rowBottom = 0;
      seek(0, 0);
    }
    phase = 'measure';
    return { wait: SETTLE };
  }
  function measure() {
    if (!target.isConnected) return finish();
    var r = rectOf(target), v = visibleRect(target);
    var vv = window.visualViewport, z = vv ? vv.scale : 1, ox = vv ? vv.offsetLeft : 0, oy = vv ? vv.offsetTop : 0;
    var right = Math.min(v.r, r.l + size.w), bottom = Math.min(v.b, r.t + size.h);
    if (right - v.l < 0.5 || bottom - v.t < 0.5) return finish();
    var tile = { sx: (v.l - ox) * z, sy: (v.t - oy) * z, sw: (right - v.l) * z, sh: (bottom - v.t) * z,
                 dx: (v.l - r.l) * z, dy: (v.t - r.t) * z, vw: window.innerWidth };
    if (single) {
      phase = 'end';
      return { tile: tile };
    }
    var x1 = right - r.l, y1 = bottom - r.t;
    phase = 'advance';
    if (tx === 0) {
      if (tiles > 0 && y1 <= rowBottom + 0.5) return finish();   // nothing further down can be brought into view
      rowBottom = y1;
    }
    if (x1 < size.w - 0.75 && x1 > tx + 1.5) {
      tx = x1 - 1;
    } else {
      tx = 0;
      if (rowBottom >= size.h - 0.75) phase = 'end';
      else ty = rowBottom - 1;   // a pixel over the last part, so no seam shows between them
    }
    if (++tiles >= MAX_TILES) phase = 'end';
    return { tile: tile };
  }

  function restore() {
    clearTimeout(watchdog);
    if (raf) cancelAnimationFrame(raf);
    unlisten();
    box.remove();
    styles.slice().forEach(function (s) { removeStyle(s.sheet); });
    for (var i = restores.length - 1; i >= 0; i--) restores[i]();
    restores = []; docs = [];
  }
  function finish() {
    restore();
    phase = 'done';
    return { done: true };
  }
  function cancel() {
    restore();
    phase = 'cancel';
  }
  function step() {
    clearTimeout(watchdog);
    var out;
    if (phase === 'pick') return { wait: 100 };
    if (phase === 'cancel') out = { cancel: true };
    else if (phase === 'done' || phase === 'end') out = finish();
    else if (phase === 'prepare') out = prepare();
    else if (phase === 'advance') { seek(tx, ty); phase = 'measure'; out = { wait: SETTLE }; }
    else out = measure();
    // The app stopped asking (tab closed, error): the page is put back.
    if (phase !== 'done' && phase !== 'cancel') watchdog = setTimeout(cancel, 15000);
    return out;
  }

  document.documentElement.appendChild(box);
  try { box.showPopover(); } catch (e) {}   // the top layer, above the page's own dialogs
  setUp(document);
  window.__melonShot = { step: step, cancel: cancel };
  return { ok: true };
})()
