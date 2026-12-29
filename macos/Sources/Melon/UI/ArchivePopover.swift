import SwiftUI

/// The Archive panel (Arc's clock): tabs that were closed automatically after a while, or by hand, for the current
/// Space. Search, click to reopen, remove one, or clear the lot.
struct ArchivePopover: View {
    @ObservedObject var store: ArchiveStore
    let spaceId: String?
    let restore: (ArchivedTab) -> Void
    @State private var query = ""

    private static let panelOwner = "archive"
    static func toggle(from anchor: PanelAnchor, store: ArchiveStore, spaceId: String?, restore: @escaping (ArchivedTab) -> Void) {
        if InWindowPanel.isShowing(panelOwner) { InWindowPanel.dismiss(); return }
        guard let view = anchor.view else { return }
        InWindowPanel.show(owner: panelOwner, from: view) {
            ArchivePopover(store: store, spaceId: spaceId, restore: { InWindowPanel.dismiss(); restore($0) })
        }
    }

    private var shown: [ArchivedTab] {
        let inSpace = store.items.filter { $0.spaceId == spaceId }
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        return q.isEmpty ? inSpace : inSpace.filter { $0.title.lowercased().contains(q) || $0.url.lowercased().contains(q) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(L10n.t("Archive")).font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer()
                if !shown.isEmpty {
                    Button(L10n.t("Clear")) { store.clear(spaceId: spaceId) }
                        .buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(Theme.textMuted)
                }
            }
            .padding(.horizontal, 12).padding(.top, 12).padding(.bottom, 8)
            TextField(L10n.t("Search archived tabs"), text: $query)
                .textFieldStyle(.roundedBorder).font(.system(size: 12))
                .padding(.horizontal, 10).padding(.bottom, 8)
                .accessibilityLabel(L10n.t("Search archived tabs"))
            Divider().overlay(Theme.separator)
            if shown.isEmpty {
                Text(query.isEmpty ? L10n.t("Nothing archived yet.\nTabs you leave alone are archived automatically.") : L10n.t("No matches"))
                    .font(.system(size: 12)).foregroundStyle(Theme.textMuted).multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity).padding(.vertical, 26).padding(.horizontal, 12)
            } else {
                ScrollView {
                    VStack(spacing: 2) { ForEach(shown) { row($0) } }.padding(6)
                }.frame(maxHeight: 340)
            }
        }
        .frame(width: 320)
        .background(Theme.sidebarTop)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L10n.t("Archive"))
    }

    private func row(_ t: ArchivedTab) -> some View {
        HStack(spacing: 6) {
            Button { restore(t) } label: {
                HStack(spacing: 10) {
                    Image(systemName: "globe").font(.system(size: 13)).foregroundStyle(Theme.textMuted).frame(width: 18)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(t.title.isEmpty ? t.url : t.title).font(.system(size: 12)).foregroundStyle(Theme.text).lineLimit(1)
                        Text(subtitle(t)).font(.system(size: 10)).foregroundStyle(Theme.textFaint).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.t("Reopen {title}", ["title": t.title.isEmpty ? t.url : t.title]))
            Button { store.remove(t.id) } label: {
                Image(systemName: "xmark").font(.system(size: 9, weight: .semibold)).foregroundStyle(Theme.textFaint)
                    .frame(width: 20, height: 20).contentShape(Rectangle())
            }
            .buttonStyle(.plain).help(L10n.t("Remove from archive")).accessibilityLabel(L10n.t("Remove from archive"))
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
    }

    private func subtitle(_ t: ArchivedTab) -> String {
        let host = URL(string: t.url)?.host ?? t.url
        let ago = RelativeDateTimeFormatter().localizedString(for: t.archivedAt, relativeTo: Date())
        return [host, t.folderName, ago].compactMap { $0 }.joined(separator: " · ")
    }
}
