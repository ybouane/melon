import SwiftUI

/// The sidebar's now-playing card (Arc's media player): what's playing and where, with play/pause, mute, Picture in
/// Picture (for video) and a jump back to the tab. Hidden when nothing is playing.
struct NowPlayingCard: View {
    @ObservedObject var media: MediaController
    var accentHex: String?

    var body: some View {
        if let s = media.current {
            HStack(spacing: 8) {
                Button { media.goToTab() } label: {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(s.title).font(.system(size: 12, weight: .semibold)).lineLimit(1)
                            .foregroundStyle(Theme.frameText(accentHex))
                        Text([s.artist, s.host].filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.system(size: 10.5)).lineLimit(1)
                            .foregroundStyle(Theme.frameTextMuted(accentHex))
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Go to the tab")
                .accessibilityLabel("Now playing: \(s.title). Go to tab")
                control(s.muted ? "speaker.slash.fill" : "speaker.wave.2.fill", s.muted ? "Unmute tab" : "Mute tab") { media.toggleMute() }
                if s.hasVideo {
                    control("pip.enter", "Picture in Picture") { media.togglePictureInPicture() }
                }
                control(s.playing ? "pause.fill" : "play.fill", s.playing ? "Pause" : "Play") { media.togglePlay() }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Theme.frameText(accentHex).opacity(0.10)))
            .padding(.horizontal, 8).padding(.bottom, 4)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Media player")
        }
    }

    private func control(_ symbol: String, _ label: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) {
            Image(systemName: symbol).font(.system(size: 12, weight: .medium))
                .foregroundStyle(Theme.frameText(accentHex).opacity(0.85))
                .frame(width: 26, height: 26).contentShape(Rectangle())
        }
        .buttonStyle(ChromeButtonStyle(accentHex: accentHex))
        .help(label).accessibilityLabel(label)
    }
}
