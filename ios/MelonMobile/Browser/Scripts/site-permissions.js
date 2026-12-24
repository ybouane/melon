// Location, notifications and clipboard reads for a browser engine with no native question for them: a script at the start
// of every frame asks Melon (the same Don't Allow / Allow Once / Always Allow prompt as the camera, remembered per site),
// and only then lets the page reach the real API (or, for notifications, which a mobile web view doesn't have, Melon's
// own). Shared by the iPhone and Android apps: `send` posts a message and returns a promise of the answer;
// `options.geolocation` false leaves location to the engine's own delegate (Android has one).
(function (send, options) {
  if (window.__melonPerm) return;
  Object.defineProperty(window, '__melonPerm', { value: true });
  var post = function (kind, extra) {
    return send(Object.assign({ kind: kind }, extra || {}));
  };
  var blocked = function (err) {
    if (typeof err !== 'function') return;
    setTimeout(function () { err({ code: 1, message: 'User denied Geolocation', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }); }, 0);
  };
  // Location: ask first, then the real API (the system adds its own one-time prompt).
  try {
    var g = options.geolocation === false ? null : navigator.geolocation;
    if (g) {
      var cur = g.getCurrentPosition.bind(g), watch = g.watchPosition.bind(g), clear = g.clearWatch.bind(g);
      var n = 0, ids = {};
      g.getCurrentPosition = function (ok, err, opt) {
        post('geolocation').then(function (a) { if (a) cur(ok, err, opt); else blocked(err); }, function () { blocked(err); });
      };
      g.watchPosition = function (ok, err, opt) {
        var id = ++n;
        post('geolocation').then(function (a) { if (a) { if (id in ids) ids[id] = watch(ok, err, opt); } else blocked(err); }, function () { blocked(err); });
        ids[id] = null;
        return id;
      };
      g.clearWatch = function (id) { if (ids[id] != null) clear(ids[id]); delete ids[id]; };
    }
  } catch (e) {}
  // Clipboard reads: a site the person blocked gets a refusal; otherwise the system's own Paste prompt decides.
  try {
    // The answer is a private variable the page can only set to "blocked", never back.
    var clipboardBlocked = false;
    Object.defineProperty(window, '__melonBlockClipboard', { value: function () { clipboardBlocked = true; } });
    var proto = window.Clipboard && window.Clipboard.prototype;
    if (proto) {
      ['readText', 'read'].forEach(function (m) {
        var real = proto[m];
        if (!real) return;
        // On the prototype, and fixed there: the page can't reach the real one around it.
        Object.defineProperty(proto, m, { configurable: false, writable: false, value: function () {
          // Synchronous, so the page's tap still counts as the gesture the system's Paste prompt needs.
          if (clipboardBlocked) return Promise.reject(new DOMException('Read permission denied.', 'NotAllowedError'));
          return real.apply(this, arguments);
        } });
      });
    }
  } catch (e) {}
  // Notifications: mobile web views have none, so Melon provides them (shown by the system while Melon runs).
  if (typeof window.Notification === 'undefined') {
    var perm = 'default';
    var N = function (title, opts) {
      if (!(this instanceof N)) throw new TypeError("Failed to construct 'Notification': Please use the 'new' operator.");
      opts = opts || {};
      this.title = String(title); this.body = opts.body || ''; this.tag = opts.tag || ''; this.icon = opts.icon || '';
      this.data = opts.data; this.onclick = this.onshow = this.onclose = this.onerror = null;
      if (perm === 'granted') post('notify', { title: this.title, body: this.body, tag: this.tag });
    };
    N.prototype.close = function () {};
    N.prototype.addEventListener = N.prototype.removeEventListener = function () {};
    Object.defineProperty(N, 'permission', { get: function () { return perm; } });
    N.maxActions = 2;
    N.requestPermission = function (cb) {
      return post('notifications').then(function (r) { perm = r; if (typeof cb === 'function') cb(r); return r; });
    };
    window.Notification = N;
    post('notificationState').then(function (r) { perm = r; }, function () {});
  }
})
