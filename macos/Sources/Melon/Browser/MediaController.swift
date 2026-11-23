import Combine
import Foundation

/// What a page reports about its media (read from `navigator.mediaSession` and the page's audio/video elements).
struct MediaState: Equatable {
    var tabId: UUID
    var title: String
    var artist: String
    var host: String
    var playing: Bool
    var hasVideo: Bool
    var muted: Bool
    var position: Double
    var duration: Double
    /// The video is out in a Picture-in-Picture window (which has its own controls).
    var inPictureInPicture = false
    /// The page has its own previous / next track buttons (YouTube, Spotify, SoundCloud…).
    var hasPrevious = false
    var hasNext = false
}

/// Arc's "now playing": a small player for the tab that is making sound, so you can pause, mute, pop it out or jump
/// back to it from any other tab. Page state is read through the tab's own JavaScript (media session metadata first,
/// the page title as fallback) — no engine support needed.
@MainActor
final class MediaController: ObservableObject {
    static let shared = MediaController()
    @Published private(set) var current: MediaState?
    /// Whether the sidebar shows the player: something is playing, its tab isn't on screen (the selected tab or in the
    /// selected tab's split), it isn't in Picture in Picture, and it wasn't dismissed.
    @Published private(set) var showsCard = false
    /// Dismissed with ✕: hidden until that tab plays again.
    private var dismissedTab: UUID?
    private var dismissedAt = Date.distantPast
    private var activeSub: AnyCancellable?
    private var timer: Timer?
    private weak var browser: BrowserModel?
    /// The playing tab, for its icon (the same one its sidebar row shows).
    func tab(_ id: UUID) -> TabInfo? { browser?.info(id) }
    /// The tab we last showed: kept (paused) after audio stops, until its media goes away.
    private var lastTab: UUID?

    /// Reads one tab's media. Returns an object: the engine JSON-encodes results, so a pre-stringified value would double-encode.
    static let probeScript = """
    (() => {
      const els = [...document.querySelectorAll('video,audio')];
      const el = els.find(e => !e.paused && !e.ended) || els.find(e => e.readyState > 0) || els[0];
      if (!el) return { has: false };
      const md = navigator.mediaSession && navigator.mediaSession.metadata;
      return {
        has: true,
        playing: !el.paused && !el.ended,
        video: el.tagName === 'VIDEO' && el.videoWidth > 0,
        title: (md && md.title) || document.title || '',
        artist: (md && md.artist) || '',
        t: isFinite(el.currentTime) ? el.currentTime : 0,
        d: isFinite(el.duration) ? el.duration : 0,
        pip: !!document.pictureInPictureElement,
        prev: !!document.querySelector(Q_PREV),
        next: !!document.querySelector(Q_NEXT)
      };
    })()
    """.replacingOccurrences(of: "Q_PREV", with: prevSelector).replacingOccurrences(of: "Q_NEXT", with: nextSelector)

    /// The page's own previous / next buttons: sites don't expose their media-session handlers to scripts, so the player
    /// presses the buttons the page shows (YouTube, YouTube Music, Spotify, SoundCloud, Apple Music, then buttons labelled "Next track/song/video/episode").
    static let prevSelector = #"'.ytp-prev-button:not([style*=\"display: none\"]), ytmusic-player-bar .previous-button, [data-testid=control-button-skip-back], .skipControl__previous, button[aria-label^=\"Previous track\" i], button[aria-label^=\"Previous song\" i], button[aria-label^=\"Previous video\" i], button[aria-label^=\"Previous episode\" i]'"#
    static let nextSelector = #"'.ytp-next-button:not([style*=\"display: none\"]), ytmusic-player-bar .next-button, [data-testid=control-button-skip-forward], .skipControl__next, button[aria-label^=\"Next track\" i], button[aria-label^=\"Next song\" i], button[aria-label^=\"Next video\" i], button[aria-label^=\"Next episode\" i]'"#

    static func pressScript(_ selector: String) -> String {
        "(() => { const b = document.querySelector(\(selector)); if (!b) return { ok: false }; b.click(); return { ok: true }; })()"
    }

    static let toggleScript = """
    (() => {
      const els = [...document.querySelectorAll('video,audio')];
      const el = els.find(e => !e.paused && !e.ended) || els.find(e => e.readyState > 0) || els[0];
      if (!el) return { ok: false };
      if (el.paused) el.play(); else el.pause();
      return { ok: true };
    })()
    """

    /// Start polling. Cheap: only audible tabs (and the tab already shown) are asked.
    func attach(_ browser: BrowserModel) {
        self.browser = browser
        activeSub = browser.$activeTabId.receive(on: RunLoop.main).sink { [weak self] _ in
            Task { @MainActor in self?.updateShowsCard() }
        }
        guard timer == nil else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.poll() }
        }
    }

    private func poll() {
        guard let browser else { return }
        let audible = browser.tabs.filter { $0.audible && !$0.incognito }.map(\.id)
        // Prefer a tab that's audible right now; else keep the last one so a paused player stays reachable.
        let target = audible.first(where: { $0 == lastTab }) ?? audible.first ?? lastTab
        guard let id = target, browser.info(id) != nil, let host = browser.host(for: id) else {
            if current != nil { current = nil }
            lastTab = nil
            updateShowsCard()
            return
        }
        host.evaluateJS(Self.probeScript) { [weak self] raw in
            Task { @MainActor in self?.apply(raw, tabId: id) }
        }
    }

    private func apply(_ raw: String?, tabId: UUID) {
        guard let browser, let info = browser.info(tabId) else { return }
        guard let raw, let data = raw.data(using: .utf8),
              let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any], o["has"] as? Bool == true else {
            // The page has no media any more (or can't be read): drop the card unless audio is still coming from it.
            if !info.audible { current = nil; lastTab = nil }
            updateShowsCard()
            return
        }
        lastTab = tabId
        let title = (o["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? info.displayTitle
        let next = MediaState(
            tabId: tabId, title: title, artist: o["artist"] as? String ?? "",
            host: URL(string: info.url)?.host ?? "", playing: o["playing"] as? Bool ?? false,
            hasVideo: o["video"] as? Bool ?? false, muted: browser.isMuted(tabId),
            position: o["t"] as? Double ?? 0, duration: o["d"] as? Double ?? 0,
            inPictureInPicture: o["pip"] as? Bool ?? false,
            hasPrevious: o["prev"] as? Bool ?? false, hasNext: o["next"] as? Bool ?? false)
        // A dismissed player comes back when its tab starts playing again (or another tab plays).
        if let d = dismissedTab, d != tabId || (next.playing && Date().timeIntervalSince(dismissedAt) > 3) { dismissedTab = nil }
        if next != current { current = next }
        updateShowsCard()
    }

    /// Whether the tab is on screen: the selected tab, or another pane of the selected tab's split.
    func isOnScreen(_ id: UUID) -> Bool {
        guard let browser, let active = browser.activeTabId else { return false }
        if active == id { return true }
        guard let gid = browser.info(active)?.splitId else { return false }
        return browser.info(id)?.splitId == gid
    }

    private func updateShowsCard() {
        let show = current.map { s in !s.inPictureInPicture && !isOnScreen(s.tabId) && dismissedTab != s.tabId } ?? false
        if show != showsCard { showsCard = show }
    }

    func previousTrack() { press(Self.prevSelector) }
    func nextTrack() { press(Self.nextSelector) }
    private func press(_ selector: String) {
        guard let s = current, let host = browser?.host(for: s.tabId) else { return }
        host.evaluateJSWithGesture(Self.pressScript(selector)) { [weak self] _ in Task { @MainActor in self?.poll() } }
    }

    /// ✕: pause and hide the player until that tab plays again.
    func dismiss() {
        guard let s = current else { return }
        if s.playing, let host = browser?.host(for: s.tabId) { host.evaluateJS(Self.toggleScript) { _ in } }
        dismissedTab = s.tabId
        dismissedAt = Date()
        current?.playing = false
        updateShowsCard()
    }

    func togglePlay() {
        guard let s = current, let host = browser?.host(for: s.tabId) else { return }
        host.evaluateJS(Self.toggleScript) { [weak self] _ in Task { @MainActor in self?.poll() } }
    }

    func toggleMute() {
        guard let s = current else { return }
        browser?.toggleMute(s.tabId)
        poll()
    }

    /// Pop the tab's video out into a floating Picture-in-Picture window (or back, if it's already out). The request
    /// is started in the page; the outcome is left in `window.__melonPip` so a failure (no video, PiP disabled by the
    /// site) can be read back instead of silently doing nothing.
    static let pipScript = """
    (() => {
      window.__melonPip = 'pending';
      const vids = [...document.querySelectorAll('video')].filter(v => v.videoWidth > 0 && !v.disablePictureInPicture);
      vids.sort((a, b) => b.videoWidth * b.videoHeight - a.videoWidth * a.videoHeight);
      const run = document.pictureInPictureElement
        ? document.exitPictureInPicture().then(() => 'closed')
        : vids[0] ? vids[0].requestPictureInPicture().then(() => 'open') : Promise.reject(new Error('no-video'));
      run.then(r => { window.__melonPip = r; }, e => { window.__melonPip = 'error:' + ((e && e.name) || e) + ':' + ((e && e.message) || ''); });
      return { started: true };
    })()
    """

    /// Reads back how the last Picture-in-Picture request went ("open", "closed", "pending" or "error:…").
    func pipResult(_ completion: @escaping (String) -> Void) {
        guard let s = current, let host = browser?.host(for: s.tabId) else { return completion("error:no-tab") }
        host.evaluateJS("({ r: String(window.__melonPip || '') })") { raw in
            let r = raw.flatMap { $0.data(using: .utf8) }.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["r"] as? String
            completion(r ?? "")
        }
    }

    func togglePictureInPicture() {
        guard let s = current, s.hasVideo, let host = browser?.host(for: s.tabId) else { return }
        host.evaluateJSWithGesture(Self.pipScript) { _ in }
    }

    func goToTab() {
        guard let s = current else { return }
        browser?.select(s.tabId)
    }
}
