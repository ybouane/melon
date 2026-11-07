import SwiftUI

// How a split draws in the sidebar (SplitTabStyle): the geometry shared by every drawing, the layout glyph, and the
// Settings picker that previews each style as a corner of the sidebar.

extension PaneNode {
    /// Each leaf's rectangle when the tree fills `rect`, honoring the split's fractions, with `gap` between siblings.
    func leafRects(in rect: CGRect, gap: CGFloat) -> [(id: UUID, rect: CGRect)] {
        if let id = tabId { return [(id, rect)] }
        let n = children.count
        guard n > 0 else { return [] }
        let horizontal = axis == .horizontal
        let span = max(0, (horizontal ? rect.width : rect.height) - gap * CGFloat(n - 1))
        var pos = horizontal ? rect.minX : rect.minY
        var out: [(id: UUID, rect: CGRect)] = []
        for (i, child) in children.enumerated() {
            let len = span * (i < fractions.count ? fractions[i] : 1 / CGFloat(n))
            let r = horizontal ? CGRect(x: pos, y: rect.minY, width: len, height: rect.height)
                               : CGRect(x: rect.minX, y: pos, width: rect.width, height: len)
            out += child.leafRects(in: r, gap: gap)
            pos += len + gap
        }
        return out
    }

    /// How many rows the grid stacks at its tallest point (a column beside a two-pane stack is two rows).
    var rowCount: Int {
        if tabId != nil { return 1 }
        return axis == .vertical ? children.reduce(0) { $0 + $1.rowCount } : children.map(\.rowCount).max() ?? 1
    }

    /// The panes top to bottom, then left to right, as a reader scans the grid.
    var readingOrder: [UUID] {
        leafRects(in: CGRect(x: 0, y: 0, width: 1000, height: 1000), gap: 0)
            .sorted { ($0.rect.minY.rounded(), $0.rect.minX) < ($1.rect.minY.rounded(), $1.rect.minX) }
            .map(\.id)
    }

    /// Two panes side by side or one above the other: the layouts Hybrid draws as chips.
    var isSimplePair: Bool { tabId == nil && children.count == 2 && children.allSatisfy(\.isLeaf) }
}

/// The split's schematic: one rounded cell per pane, the lit pane solid.
struct SplitGlyph: View {
    let tree: PaneNode
    var lit: UUID? = nil
    let ink: Color

    var body: some View {
        Canvas { ctx, size in
            let gap = max(1, min(size.width, size.height) / 7)
            for (id, r) in tree.leafRects(in: CGRect(origin: .zero, size: size).insetBy(dx: 0.5, dy: 0.5), gap: gap) {
                ctx.fill(Path(roundedRect: r, cornerRadius: min(1.6, r.width / 3, r.height / 3)),
                         with: .color(ink.opacity(id == lit ? 0.95 : 0.32)))
            }
        }
        .accessibilityHidden(true)
    }
}

// MARK: - Settings picker

/// The Split tabs choice in Settings: each style drawn as the top of a sidebar holding a two-column split and a column
/// beside a stack, in the default background, so the choice reads as what the sidebar will show.
struct SplitTabStylePicker: View {
    @Binding var style: SplitTabStyle
    let hex: String
    let background: SpaceBackground

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Split tabs")
            HStack(spacing: 10) {
                ForEach(SplitTabStyle.allCases) { s in
                    SplitTabStyleCard(style: s, hex: hex, background: background, selected: style == s)
                        .onTapGesture { Motion.with(.easeOut(duration: 0.15)) { style = s } }
                        .a11yButton("\(s.title) split tabs", value: style == s ? "Selected" : nil, hint: s.summary,
                                    selected: style == s, activate: { style = s })
                        .a11yKeyboard(cornerRadius: 10, activate: { style = s })
                }
            }
            Text(style.summary)
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .id(style)
        }
        .padding(.vertical, 2)
    }
}

private struct SplitTabStyleCard: View {
    let style: SplitTabStyle
    let hex: String
    let background: SpaceBackground
    let selected: Bool
    @State private var hover = false

    var body: some View {
        VStack(spacing: 7) {
            ZStack(alignment: .topLeading) {
                BackgroundSurface(background: background, hex: hex)
                SplitStyleSketch(style: style, inkIsDark: inkIsDark).padding(.horizontal, 6).padding(.top, 7)
            }
            .frame(height: 112)
            .frame(maxWidth: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(Color.primary.opacity(hover && !selected ? 0.3 : 0.12), lineWidth: 1))
            .padding(3)
            .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous)
                .strokeBorder(Color.accentColor, lineWidth: 2).opacity(selected ? 1 : 0))
            HStack(spacing: 4) {
                Text(style.title).font(.system(size: 12, weight: selected ? .semibold : .regular))
                if style == .hybrid {
                    Text("Default").font(.system(size: 9.5, weight: .medium)).foregroundStyle(.secondary)
                        .padding(.horizontal, 4).padding(.vertical, 1)
                        .background(Capsule().fill(Color.primary.opacity(0.07)))
                }
            }
        }
        .frame(maxWidth: .infinity)
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .animation(Motion.anim(.easeOut(duration: 0.12)), value: hover)
    }

    /// The frame's ink, by the same luma rule the window uses for its text.
    private var inkIsDark: Bool {
        let c = Theme.nsFrame(Theme.nsAccent(hex), light: background.isLight).usingColorSpace(.sRGB) ?? .black
        return (0.299 * c.redComponent + 0.587 * c.greenComponent + 0.114 * c.blueComponent) > 0.6
    }
}

/// A style's drawing at preview size: a plain tab, then a two-column split and a column beside a stack, with colored
/// squares for favicons and bars for titles.
private struct SplitStyleSketch: View {
    let style: SplitTabStyle
    let inkIsDark: Bool

    private static let ids = (0..<3).map { _ in UUID() }
    private static let colors: [Color] = [Color(hex: 0x8FD19E), Color(hex: 0x2F7DE1), Color(hex: 0xF5A524)]
    private static let pair = PaneNode(axis: .horizontal, children: [PaneNode(leaf: ids[0]), PaneNode(leaf: ids[1])], fractions: [])
    private static let mixed = PaneNode(axis: .horizontal, children: [
        PaneNode(leaf: ids[0]),
        PaneNode(axis: .vertical, children: [PaneNode(leaf: ids[2]), PaneNode(leaf: ids[1])], fractions: []),
    ], fractions: [])

    private func ink(_ a: Double) -> Color { (inkIsDark ? Color.black : Color.white).opacity(a) }
    private var pill: Color { ink(inkIsDark ? 0.06 : 0.07) }
    private var pillOn: Color { ink(inkIsDark ? 0.13 : 0.18) }
    private func color(_ id: UUID) -> Color { Self.colors[Self.ids.firstIndex(of: id) ?? 0] }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 4) {
                RoundedRectangle(cornerRadius: 1.5).fill(Color(hex: 0xE5484D)).frame(width: 6, height: 6)
                Capsule().fill(ink(0.45)).frame(width: 46, height: 2.4)
            }
            .padding(.leading, 5).frame(height: 10)
            group(Self.pair, focused: Self.ids[0])
            group(Self.mixed, focused: Self.ids[2])
        }
    }

    private func group(_ tree: PaneNode, focused: UUID) -> some View {
        let drawing: SplitTabStyle = style == .hybrid ? (tree.isSimplePair ? .map : .card) : style
        return Group {
            switch drawing {
            case .map, .hybrid: map(tree, focused: focused)
            case .rows: rows(tree, focused: focused)
            case .card: card(tree, focused: focused)
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(pill))
    }

    private func map(_ tree: PaneNode, focused: UUID) -> some View {
        let rows = tree.rowCount, rh: CGFloat = rows > 1 ? 11 : 13
        return GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                ForEach(tree.leafRects(in: CGRect(x: 0, y: 0, width: geo.size.width, height: geo.size.height), gap: 1.5), id: \.id) { cell in
                    HStack(spacing: 3) {
                        RoundedRectangle(cornerRadius: 1.2).fill(color(cell.id)).frame(width: 5, height: 5)
                        if cell.rect.width > 34 { Capsule().fill(ink(cell.id == focused ? 0.75 : 0.4)).frame(height: 2.2).padding(.trailing, 6) }
                    }
                    .padding(.leading, cell.rect.width > 34 ? 4 : 0)
                    .frame(width: cell.rect.width, height: cell.rect.height, alignment: cell.rect.width > 34 ? .leading : .center)
                    .background(RoundedRectangle(cornerRadius: 3.5, style: .continuous).fill(cell.id == focused ? pillOn : pill))
                    .offset(x: cell.rect.minX, y: cell.rect.minY)
                }
            }
        }
        .frame(height: CGFloat(rows) * rh + CGFloat(rows - 1) * 1.5)
    }

    private func rows(_ tree: PaneNode, focused: UUID) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 3) {
                SplitGlyph(tree: tree, ink: ink(1)).frame(width: 8, height: 6)
                Capsule().fill(ink(0.3)).frame(width: 20, height: 2)
            }
            .padding(.leading, 3).frame(height: 8)
            ForEach(tree.readingOrder, id: \.self) { id in
                HStack(spacing: 3) {
                    SplitGlyph(tree: tree, lit: id, ink: ink(1)).frame(width: 7, height: 5)
                    RoundedRectangle(cornerRadius: 1.2).fill(color(id)).frame(width: 5, height: 5)
                    Capsule().fill(ink(id == focused ? 0.75 : 0.4)).frame(width: 34, height: 2.2)
                    Spacer(minLength: 0)
                }
                .padding(.leading, 3).frame(height: 10)
                .background(RoundedRectangle(cornerRadius: 3, style: .continuous).fill(id == focused ? pillOn : .clear))
            }
        }
    }

    private func card(_ tree: PaneNode, focused: UUID) -> some View {
        HStack(spacing: 5) {
            ZStack(alignment: .topLeading) {
                ForEach(tree.leafRects(in: CGRect(x: 0, y: 0, width: 20, height: 15), gap: 1), id: \.id) { cell in
                    RoundedRectangle(cornerRadius: 1.8, style: .continuous).fill(cell.id == focused ? pillOn : pill)
                        .overlay(RoundedRectangle(cornerRadius: 0.8).fill(color(cell.id)).frame(width: 3.6, height: 3.6))
                        .frame(width: cell.rect.width, height: cell.rect.height)
                        .offset(x: cell.rect.minX, y: cell.rect.minY)
                }
            }
            .frame(width: 20, height: 15, alignment: .topLeading)
            VStack(alignment: .leading, spacing: 3) {
                Capsule().fill(ink(0.75)).frame(width: 34, height: 2.4)
                Capsule().fill(ink(0.32)).frame(width: 46, height: 2)
            }
            Spacer(minLength: 0)
        }
        .padding(2).frame(height: 19)
    }
}
