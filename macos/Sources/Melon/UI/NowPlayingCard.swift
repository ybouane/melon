import SwiftUI

/// The sidebar's now-playing card (Arc's media player), shown only while the playing tab is off screen and not in
/// Picture in Picture. Compact: the site's icon (jumps to the tab), previous, play/pause, next, mute. Hovered, it also
/// shows the title with Picture in Picture and ✕ (pause and hide until the tab plays again).
struct NowPlayingCard: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    @ObservedObject var media: MediaController
    var accentHex: String?
    @ObservedObject private var icons = FaviconStore.shared
    @ObservedObject private var pageIcons = PageIconImages.shared
    @State private var hovered = false

    var body: some View {
        if media.showsCard, let s = media.current {
            let light = Theme.frameIsLight(accentHex)
            VStack(alignment: .leading, spacing: 4) {
                if hovered {
                    HStack(spacing: 4) {
                        Button { media.goToTab() } label: {
                            Text(s.title).font(.system(size: 12.5, weight: .medium)).lineLimit(1)
                                .foregroundStyle(Theme.frameText(accentHex))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .help(t("Go to the tab"))
                        .accessibilityLabel(t("Now playing: {title}. Go to tab", ["title": s.title]))
                        if s.hasVideo {
                            control("pip", t("Picture in Picture")) { media.togglePictureInPicture() }
                        }
                        control("xmark", t("Close player")) { media.dismiss() }
                    }
                    .padding(.leading, 6)
                    .transition(.opacity)
                }
                HStack(spacing: 0) {
                    Button { media.goToTab() } label: { siteIcon(s, light: light) }
                        .buttonStyle(.plain)
                        .help(t("Go to the tab"))
                        .accessibilityLabel(s.host.isEmpty ? t("Go to the tab") : t("Go to {host}", ["host": s.host]))
                    Spacer(minLength: 4)
                    control("backward.end.fill", t("Previous"), enabled: s.hasPrevious) { media.previousTrack() }
                    Spacer(minLength: 4)
                    control(s.playing ? "pause.fill" : "play.fill", s.playing ? t("Pause") : t("Play"), prominent: true) { media.togglePlay() }
                    Spacer(minLength: 4)
                    control("forward.end.fill", t("Next"), enabled: s.hasNext) { media.nextTrack() }
                    Spacer(minLength: 4)
                    control(s.muted ? "speaker.slash.fill" : "speaker.wave.2.fill", s.muted ? t("Unmute tab") : t("Mute tab")) { media.toggleMute() }
                }
            }
            .padding(.horizontal, 6).padding(.vertical, 5)
            .sidebarGlass(RoundedRectangle(cornerRadius: 12, style: .continuous), light: light)
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(LinearGradient(colors: [.white.opacity(light ? 0.8 : 0.16), .white.opacity(light ? 0.2 : 0.03)],
                                                 startPoint: .top, endPoint: .bottom), lineWidth: 0.75)
            )
            .onHover { h in withAnimation(Motion.anim(.easeOut(duration: 0.16))) { hovered = h } }
            .padding(.horizontal, 8).padding(.bottom, 4)
            .accessibilityElement(children: .contain)
            .accessibilityLabel(t("Media player"))
        }
    }

    /// The playing site's icon (no plate), with a level meter while sound is playing.
    private func siteIcon(_ s: MediaState, light: Bool) -> some View {
        // The tab's own icon (what its sidebar row shows: the page's sharp icon), else the site's stored one.
        let tabIcon = media.tab(s.tabId).flatMap { PageIconImages.shared.tabIcon($0, remember: false)?.image }
        let icon = tabIcon == nil ? FaviconStore.shared.native(pageURL: "https://\(s.host)/") : nil
        return Group {
            if let img = tabIcon ?? icon?.image {
                Image(nsImage: img).resizable().interpolation(.high).scaledToFit()
                    .frame(width: 18, height: 18)
                    .clipShape(RoundedRectangle(cornerRadius: icon?.kind == .touch ? 4 : 2, style: .continuous))
            } else {
                Image(systemName: s.hasVideo ? "play.rectangle.fill" : "music.note")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(Theme.frameText(accentHex).opacity(0.85))
            }
        }
        .frame(width: 32, height: 26)
        .contentShape(Rectangle())
    }

    private func control(_ symbol: String, _ label: String, prominent: Bool = false, enabled: Bool = true,
                         _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: symbol).font(.system(size: prominent ? 14 : 12, weight: prominent ? .semibold : .medium))
                .foregroundStyle(Theme.frameText(accentHex).opacity(enabled ? (prominent ? 0.95 : 0.8) : 0.3))
                .frame(width: 30, height: 26).contentShape(Rectangle())
        }
        .buttonStyle(ChromeButtonStyle(accentHex: accentHex))
        .disabled(!enabled)
        .help(label).accessibilityLabel(label)
    }
}
