import SwiftUI

/// The sidebar's now-playing card (Arc's media player): what's playing and where, with play/pause, mute, Picture in
/// Picture (for video) and a jump back to the tab. Hidden when nothing is playing.
struct NowPlayingCard: View {
    @ObservedObject private var look = A11yState.shared   // re-render when Settings changes the look
    @ObservedObject var media: MediaController
    var accentHex: String?
    @ObservedObject private var icons = FaviconStore.shared

    var body: some View {
        if let s = media.current {
            let light = Theme.frameIsLight(accentHex)
            VStack(spacing: 6) {
                Button { media.goToTab() } label: {
                    HStack(spacing: 9) {
                        artwork(s, light: light)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(s.title).font(.system(size: 12, weight: .semibold)).lineLimit(1)
                                .foregroundStyle(Theme.frameText(accentHex))
                            Text([s.artist, s.host].filter { !$0.isEmpty }.joined(separator: " · "))
                                .font(.system(size: 10.5)).lineLimit(1)
                                .foregroundStyle(Theme.frameTextMuted(accentHex))
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Go to the tab")
                .accessibilityLabel("Now playing: \(s.title). Go to tab")
                // A seekable track shows where it is; live streams (no finite duration) don't get a bar.
                if s.duration.isFinite, s.duration > 0 {
                    GeometryReader { g in
                        Capsule().fill(Theme.frameText(accentHex).opacity(0.14))
                            .overlay(alignment: .leading) {
                                Capsule().fill(Theme.frameText(accentHex).opacity(0.7))
                                    .frame(width: g.size.width * min(1, max(0, s.position / s.duration)))
                            }
                    }
                    .frame(height: 3)
                    .padding(.horizontal, 2)
                    .accessibilityHidden(true)
                }
                HStack(spacing: 14) {
                    control(s.muted ? "speaker.slash.fill" : "speaker.wave.2.fill", s.muted ? "Unmute tab" : "Mute tab") { media.toggleMute() }
                    control(s.playing ? "pause.fill" : "play.fill", s.playing ? "Pause" : "Play", prominent: true) { media.togglePlay() }
                    if s.hasVideo {
                        control("pip.enter", "Picture in Picture") { media.togglePictureInPicture() }
                    } else {
                        control("arrow.up.forward.square", "Go to the tab") { media.goToTab() }
                    }
                }
            }
            .padding(.horizontal, 8).padding(.top, 8).padding(.bottom, 4)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(Color.white.opacity(light ? 0.55 : 0.09))
                    .shadow(color: .black.opacity(light ? 0.06 : 0.18), radius: 6, y: 2)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(LinearGradient(colors: [.white.opacity(light ? 0.8 : 0.16), .white.opacity(light ? 0.2 : 0.03)],
                                                 startPoint: .top, endPoint: .bottom), lineWidth: 0.75)
            )
            .padding(.horizontal, 8).padding(.bottom, 4)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Media player")
        }
    }

    /// The playing site's icon on a small plate, with a level meter while sound is playing.
    private func artwork(_ s: MediaState, light: Bool) -> some View {
        let icon = FaviconStore.shared.native(pageURL: "https://\(s.host)/")
        return RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(Color.white.opacity(light ? 0.95 : 0.14))
            .frame(width: 34, height: 34)
            .overlay {
                if let icon {
                    Image(nsImage: icon.image).resizable().interpolation(.high).scaledToFit()
                        .frame(width: icon.kind == .touch ? 34 : 20, height: icon.kind == .touch ? 34 : 20)
                        .clipShape(RoundedRectangle(cornerRadius: icon.kind == .touch ? 8 : 3, style: .continuous))
                } else {
                    Image(systemName: s.hasVideo ? "play.rectangle.fill" : "music.note")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(light ? Color.black.opacity(0.55) : Color.white.opacity(0.8))
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if s.playing && !s.muted { LevelMeter().offset(x: 4, y: 4) }
            }
    }
    private func control(_ symbol: String, _ label: String, prominent: Bool = false, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: symbol).font(.system(size: prominent ? 14 : 12, weight: prominent ? .semibold : .medium))
                .foregroundStyle(Theme.frameText(accentHex).opacity(prominent ? 0.95 : 0.75))
                .frame(width: prominent ? 32 : 28, height: 26).contentShape(Rectangle())
        }
        .buttonStyle(ChromeButtonStyle(accentHex: accentHex))
        .help(label).accessibilityLabel(label)
    }
}

/// Three bars bouncing on a dark chip: the "sound is playing" badge on the card's artwork. Still under Reduce Motion.
private struct LevelMeter: View {
    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 12, paused: A11y.reduceMotion)) { t in
            let x = t.date.timeIntervalSinceReferenceDate
            HStack(alignment: .bottom, spacing: 1.5) {
                ForEach(0..<3) { i in
                    let h = A11y.reduceMotion ? 0.6 : 0.35 + 0.65 * abs(sin(x * (5.1 + Double(i) * 1.7) + Double(i)))
                    Capsule().fill(Color.white).frame(width: 2, height: 8 * h)
                }
            }
            .frame(width: 16, height: 14, alignment: .bottom).padding(.bottom, 2)
            .background(Capsule().fill(Color.black.opacity(0.72)).frame(width: 18, height: 14))
        }
        .accessibilityHidden(true)
    }
}
