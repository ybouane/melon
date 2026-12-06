import SwiftUI
import UIKit
import MelonKit

/// A site's icon, fetched from the site itself (no third-party favicon service), with a globe fallback.
struct Favicon: View {
    var url: URL?
    var size: CGFloat = 18
    var allowsNetwork = true

    var body: some View {
        Group {
            if allowsNetwork, let icon = iconURL {
                AsyncImage(url: icon, transaction: Transaction(animation: .easeOut(duration: 0.15))) { phase in
                    if let image = phase.image {
                        image.resizable().interpolation(.high).scaledToFit()
                    } else {
                        fallback
                    }
                }
            } else {
                fallback
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.22, style: .continuous))
        .accessibilityHidden(true)
    }

    private var iconURL: URL? {
        guard let url, let host = url.host(), let scheme = url.scheme, scheme.hasPrefix("http"), !HostLocalURL.isHostLocal(url) else { return nil }
        return URL(string: "\(scheme)://\(host)/favicon.ico")
    }

    private var fallback: some View {
        Image(systemName: "globe")
            .font(.system(size: size * 0.8))
            .foregroundStyle(.secondary)
    }
}

/// A tab's leading glyph: favicon for web tabs, the tool's symbol for tool tabs.
struct TabGlyph: View {
    var tab: SyncedTab
    var size: CGFloat = 18
    @Environment(AppModel.self) private var model: AppModel?

    var body: some View {
        icon
            // An agent tab carries its session's badge on its icon, as on the Mac's tabs: amber waiting for you, a
            // spinner while it works, green finished and not seen, red stopped with an error.
            .overlay(alignment: .topTrailing) {
                if !badge.isEmpty {
                    AgentStatusDot(badge: badge, size: max(8, size * 0.5)).offset(x: size * 0.22, y: -size * 0.22)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(badge.label.map { "Agent: \($0)" } ?? "")
            .accessibilityHidden(badge.isEmpty)
    }

    @ViewBuilder private var icon: some View {
        if let kind = tab.toolKind {
            Image(systemName: kind.symbol)
                .font(.system(size: size * 0.8, weight: .medium))
                .frame(width: size, height: size)
        } else {
            Favicon(url: tab.webURL, size: size)
        }
    }

    /// The session this agent tab shows (the one started here, else the desktop's).
    private var badge: AgentBadge {
        guard tab.toolKind == .agents, let model,
              let run = AgentTabRuns.run(for: tab.id) ?? tab.content.agentRunId else { return AgentBadge() }
        return model.agentActivity.badge(forThread: run)
    }
}

/// UIKit share sheet for things ShareLink can't do inline (files from the downloads list).
struct ActivityView: UIViewControllerRepresentable {
    var items: [Any]
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }
    func updateUIViewController(_ vc: UIActivityViewController, context: Context) {}
}

/// A friendly full-screen state with an optional action (offline, revoked, requesting access…).
struct StateView: View {
    var symbol: String
    var title: String
    var message: String?
    var actionTitle: String?
    var action: (() -> Void)?
    var progress = false

    var body: some View {
        ContentUnavailableView {
            Label {
                Text(title)
            } icon: {
                if progress { ProgressView().controlSize(.large) } else { Image(systemName: symbol) }
            }
        } description: {
            if let message { Text(message) }
        } actions: {
            if let actionTitle, let action {
                Button(actionTitle, action: action).buttonStyle(.glass)
            }
        }
    }
}

extension View {
    /// Liquid Glass in a capsule, optionally tinted, interactive.
    func glassCapsule(tint: Color? = nil, interactive: Bool = true) -> some View {
        glassEffect(.regular.tint(tint).interactive(interactive), in: .capsule)
    }

    func glassCircle(tint: Color? = nil) -> some View {
        glassEffect(.regular.tint(tint).interactive(), in: .circle)
    }
}

/// Relative time for list subtitles.
enum RelativeTime {
    static let formatter: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .short
        return f
    }()
    static func string(_ date: Date) -> String { formatter.localizedString(for: date, relativeTo: .now) }
}

enum Haptics {
    static func tap() { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
    static func select() { UISelectionFeedbackGenerator().selectionChanged() }
    static func success() { UINotificationFeedbackGenerator().notificationOccurred(.success) }
}

/// A row that stacks vertically at accessibility text sizes, so side-by-side labels and buttons don't break mid-word.
struct AdaptiveStack<Content: View>: View {
    var spacing: CGFloat? = nil
    @ViewBuilder var content: Content
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: spacing))
            : AnyLayout(HStackLayout(spacing: spacing))
        layout { content }
    }
}
