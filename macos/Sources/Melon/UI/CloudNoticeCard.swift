import SwiftUI

/// A Melon Cloud announcement above the Space icons (new features, a survey, a tip for the site in front). Signed by
/// Melon Cloud, rendered natively, dismissible; some only appear on matching sites.
struct CloudNoticeCard: View {
    @ObservedObject var messages: CloudMessages
    @ObservedObject var browser: BrowserModel
    @ObservedObject private var account = CloudAccount.shared     // signing in/out changes which notices apply
    var accentHex: String?
    @State private var hoverClose = false

    var body: some View {
        let url = browser.activeTabId.flatMap { browser.info($0)?.url }
        if let m = messages.sidebarMessage(activeURL: url) {
            card(m)
                .transition(.opacity.combined(with: .move(edge: .bottom)))
                .onAppear { messages.markShown(m.id) }
                .id(m.id)
        }
    }

    private func card(_ m: CloudMessage) -> some View {
        let light = Theme.frameIsLight(accentHex)
        let accent = Color(nsColor: CloudMessages.toneColor(m.tone) ?? Theme.nsAccent(accentHex))
        let alarming = m.tone == "warning" || m.tone == "critical"
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: m.symbol)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 24, height: 24)
                    .background(Circle().fill(LinearGradient(colors: [accent.opacity(0.95), accent.opacity(0.7)],
                                                             startPoint: .top, endPoint: .bottom)))
                    .overlay(Circle().strokeBorder(.white.opacity(0.25), lineWidth: 0.5))
                VStack(alignment: .leading, spacing: 2) {
                    if let t = m.title {
                        Text(t).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.frameText(accentHex))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    ForEach(Array(m.paragraphs.prefix(3).enumerated()), id: \.offset) { _, p in
                        Text(p).font(.system(size: 11)).foregroundStyle(Theme.frameTextMuted(accentHex))
                            .lineLimit(5).fixedSize(horizontal: false, vertical: true)
                            .padding(.top, 1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if m.dismissible ?? true {
                    Button { withAnimation(Motion.anim(.easeOut(duration: 0.18))) { messages.dismiss(m.id) } } label: {
                        Image(systemName: "xmark").font(.system(size: 9, weight: .bold))
                            .foregroundStyle(Theme.frameText(accentHex).opacity(hoverClose ? 0.9 : 0.5))
                            .frame(width: 18, height: 18)
                            .background(Circle().fill(Theme.frameText(accentHex).opacity(hoverClose ? 0.12 : 0)))
                    }
                    .buttonStyle(.plain)
                    .onHover { hoverClose = $0 }
                    .help("Dismiss")
                    .accessibilityLabel("Dismiss")
                }
            }
            if let cta = m.cta, let u = URL(string: cta.url), ["https", "melon"].contains(u.scheme ?? "") {
                Button {
                    messages.markClicked(m.id)
                    browser.newTab(url: u)
                } label: {
                    HStack(spacing: 4) {
                        Text(cta.label).font(.system(size: 11, weight: .semibold))
                        Image(systemName: "arrow.right").font(.system(size: 9, weight: .bold))
                    }
                    .foregroundStyle(light ? Color.white : Color.black.opacity(0.85))
                    .padding(.horizontal, 10).frame(height: 24)
                    .background(Capsule().fill(light ? Color.black.opacity(0.82) : Color.white.opacity(0.92)))
                }
                .buttonStyle(.plain)
                .padding(.leading, 33)
            }
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.white.opacity(light ? 0.6 : 0.09))
                .shadow(color: .black.opacity(light ? 0.06 : 0.18), radius: 6, y: 2)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(alarming ? AnyShapeStyle(accent.opacity(0.7))
                              : AnyShapeStyle(LinearGradient(colors: [.white.opacity(light ? 0.85 : 0.16), .white.opacity(light ? 0.2 : 0.03)],
                                                             startPoint: .top, endPoint: .bottom)), lineWidth: alarming ? 1 : 0.75)
        )
        .padding(.horizontal, 8).padding(.bottom, 4)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Announcement: \(m.title ?? "")")
    }
}
