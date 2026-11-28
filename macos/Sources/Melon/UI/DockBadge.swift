import AppKit
import Combine
import SwiftUI

/// The agent badge on the Dock icon (AgentBadgeView's standard): every agent combined, top-right of the icon, with how
/// many results want a look when there is more than one. Gone when nothing runs and nothing is unseen.
@MainActor
final class DockBadge {
    static let shared = DockBadge()
    private var sub: AnyCancellable?
    private var shown: (AgentBadge, Int)?

    func start() {
        sub = AgentBadges.shared.objectWillChange
            .debounce(for: .milliseconds(250), scheduler: RunLoop.main)
            .sink { [weak self] _ in self?.update() }
        update()
    }

    private func update() {
        let (badge, count) = AgentBadges.shared.appBadge()
        if let s = shown, s.0 == badge, s.1 == count { return }
        shown = (badge, count)
        let tile = NSApp.dockTile
        if badge.isEmpty {
            tile.contentView = nil
        } else {
            let size = tile.size
            let view = NSHostingView(rootView: DockIconWithBadge(badge: badge, count: count))
            view.frame = NSRect(origin: .zero, size: size)
            tile.contentView = view
        }
        tile.display()
    }
}

private struct DockIconWithBadge: View {
    let badge: AgentBadge
    let count: Int

    var body: some View {
        GeometryReader { geo in
            let side = min(geo.size.width, geo.size.height)
            ZStack(alignment: .topTrailing) {
                Image(nsImage: NSApp.applicationIconImage).resizable().interpolation(.high).scaledToFit()
                let showsCount = count > 1 && !badge.running && badge.attention != .needsYou
                ZStack {
                    AgentBadgeView(badge: badge, size: side * 0.34, ringed: false, glyph: !showsCount)
                    // More than one result: the count on the circle, in the glyph's place.
                    if showsCount {
                        Text("\(min(count, 99))").font(.system(size: side * 0.2, weight: .bold, design: .rounded))
                            .foregroundStyle(badge.attention == .failed ? .white : .black.opacity(0.85))
                    }
                }
                .shadow(color: .black.opacity(0.25), radius: side * 0.02, y: side * 0.01)
                .offset(x: -side * 0.02, y: side * 0.02)
            }
        }
    }
}
