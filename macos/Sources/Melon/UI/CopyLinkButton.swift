import AppKit
import SwiftUI

/// "Link copied" feedback, shared by the address bar's copy button, ⇧⌘C and the address field's Copy Link, so
/// every way of copying a tab's link shows the same confirmation on that tab's address bar (and VoiceOver hears it).
@MainActor
final class CopyLinkFeedback: ObservableObject {
    static let shared = CopyLinkFeedback()

    /// The tab whose address bar shows "Copied", until `duration` has passed since the last copy.
    @Published private(set) var copiedTab: UUID?
    var duration: TimeInterval = 1.5
    private var generation = 0

    /// Copy `url` (cleaned to one line, as ⇧⌘C does) and confirm it on `tab`'s address bar. False when there was
    /// nothing to copy.
    @discardableResult
    func copy(_ url: String, tab: UUID?, pasteboard: NSPasteboard = .general) -> Bool {
        let before = pasteboard.changeCount
        pasteboard.copyURL(url)
        guard pasteboard.changeCount != before else { return false }
        confirm(tab)
        return true
    }

    /// Show the confirmation on `tab` (restarting it when it's already showing) and announce it.
    func confirm(_ tab: UUID?) {
        generation += 1
        let g = generation
        copiedTab = tab
        if NSApp != nil { A11y.announce(t("Link copied")) }   // no app object in unit tests
        let wait = UInt64(max(0, duration) * 1_000_000_000)
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: wait)
            guard let self, self.generation == g else { return }
            self.copiedTab = nil
        }
    }

    func isShowing(_ tab: UUID?) -> Bool { tab != nil && copiedTab == tab }
}

/// The address bar's Copy Link glyph: sits right before the address, highlights on hover, and on a copy turns into a
/// checkmark with a small "Copied" tag beside it for `CopyLinkFeedback.duration`.
struct CopyLinkButton: View {
    let tabId: UUID?
    let url: String?
    var accentHex: String?
    /// Revealed (the bar is hovered). The button keeps its space either way, so the address never shifts.
    var visible: Bool
    var side: CGFloat = 20
    var glyph: CGFloat = 11

    @ObservedObject private var feedback = CopyLinkFeedback.shared

    var body: some View {
        let copied = feedback.isShowing(tabId)
        Button {
            if let url { feedback.copy(url, tab: tabId) }
        } label: {
            Image(systemName: copied ? "checkmark" : "link")
                .font(.system(size: glyph, weight: copied ? .bold : .medium))
                .foregroundStyle(copied ? Theme.frameText(accentHex) : Theme.frameTextMuted(accentHex))
                .modifier(SymbolReplace())
                .frame(width: side, height: side)
                .contentShape(Rectangle())
        }
        .buttonStyle(ChromeButtonStyle(accentHex: accentHex, radius: 5))
        .opacity(visible || copied ? 1 : 0)
        .allowsHitTesting(visible || copied)
        .overlay(alignment: .leading) {
            if copied {
                Text(t("Copied"))
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(Theme.frame(accentHex))
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Capsule(style: .continuous).fill(Theme.frameText(accentHex)))
                    .fixedSize()
                    .offset(x: side + 3)
                    .transition(.opacity.combined(with: .scale(scale: 0.85, anchor: .leading)))
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
        .zIndex(1)   // the tag draws over the address that follows
        .animation(Motion.anim(.easeOut(duration: 0.16)), value: copied)
        .help(t("Copy Link"))
        .accessibilityLabel(copied ? t("Link copied") : t("Copy Link"))
    }
}

/// The link → checkmark morph (macOS 14+; a plain swap before).
private struct SymbolReplace: ViewModifier {
    func body(content: Content) -> some View {
        if #available(macOS 14.0, *) { content.contentTransition(.symbolEffect(.replace)) } else { content }
    }
}
