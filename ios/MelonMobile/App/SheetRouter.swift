import SwiftUI
import MelonKit

extension View {
    /// Presents `AppModel.sheet` from here. The root presents it while the drawer is closed, the drawer while it's open,
    /// so a menu item works from either place without dismissing the drawer.
    func appSheets(when drawerOpen: Bool) -> some View {
        modifier(SheetRouter(drawerOpen: drawerOpen))
    }
}

private struct SheetRouter: ViewModifier {
    var drawerOpen: Bool
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content.sheet(item: Binding(
            get: { model.isDrawerPresented == drawerOpen ? model.sheet : nil },
            set: { model.sheet = $0 }
        )) { sheet in
            Group {
                switch sheet {
                case .history: HistoryView()
                case .favorites: FavoritesView()
                case .downloads: DownloadsView()
                case .archive: ArchiveView()
                case .settings: SettingsView()
                case .account:
                    NavigationStack {
                        AccountView().toolbar { ToolbarItem(placement: .confirmationAction) { SheetDoneButton() } }
                    }
                case .pair(let link): PairView(initialLink: link)
                case .reader: ReaderView()
                case .pageOptions: PageOptionsSheet()
                case .syncKey: SyncKeySheet()
                case .approveDevice: DeviceApprovalSheet()
                case .spaceSettings(let id): SpaceSettingsView(spaceId: id)
                }
            }
            .environment(model)
        }
    }
}

/// "Done" for a sheet whose content is also pushed elsewhere (and so doesn't carry its own close button).
private struct SheetDoneButton: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View { Button(L("Done")) { dismiss() } }
}
