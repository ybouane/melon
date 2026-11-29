import SwiftUI
import MelonKit

@main
struct MelonMobileApp: App {
    @State private var model: AppModel = MelonMobileApp.makeModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .environment(\.melonServices, model.services)
                .onOpenURL { model.handle(url: $0) }
                // Agent badges and the start page's agents follow every Space with a computer, as Spaces come and go.
                .task(id: model.spaceIds) { model.watchAgents() }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    if let url = activity.webpageURL { model.handle(url: url) }
                }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .background: model.didEnterBackground()
            case .active: model.didBecomeActive()
            default: break
            }
        }
    }

    /// `MELON_DEMO=1` (debug builds) shows demo synced Spaces and a canned environment, since MelonKit's stores can only
    /// be filled by its own sync.
    private static func makeModel() -> AppModel {
        let services = MelonServices()
        #if DEBUG
        if ProcessInfo.processInfo.environment["MELON_DEMO"] == "1" {
            let model = AppModel(services: services, directory: PhoneToolDirectory(base: DemoSpaceDirectory()), phone: PhoneStore(), isDemo: true)
            // `MELON_DEMO_SPACE=<id>` opens on that Space's new-tab screen; `MELON_DEMO_SPACE_SETTINGS=1` its settings too
            // (screenshots).
            if let sid = ProcessInfo.processInfo.environment["MELON_DEMO_SPACE"] {
                model.selectedSpaceId = sid
                model.goHome()
                if ProcessInfo.processInfo.environment["MELON_DEMO_SPACE_SETTINGS"] == "1" { model.sheet = .spaceSettings(sid) }
            }
            // `MELON_DEMO_TAB=<tab id>` opens that synced tab (a tool) full screen.
            if let tid = ProcessInfo.processInfo.environment["MELON_DEMO_TAB"], let tab = model.directory.tab(id: tid) {
                model.open(synced: tab)
            }
            // `MELON_DEMO_URL=<address>` opens it in a new tab on This Phone (the browser's own screens: page options).
            if let u = ProcessInfo.processInfo.environment["MELON_DEMO_URL"].flatMap(URL.init(string:)) {
                model.newTab(url: u, in: AppModel.phoneSpaceId)
            }
            return model
        }
        #endif
        return AppModel(services: services, directory: PhoneToolDirectory(base: LiveSpaceDirectory(services: services)), phone: PhoneStore())
    }
}

private struct MelonServicesKey: EnvironmentKey {
    static let defaultValue: MelonServices? = nil
}

extension EnvironmentValues {
    /// The MelonKit services (account, synced Spaces, environments). Nil in previews.
    var melonServices: MelonServices? {
        get { self[MelonServicesKey.self] }
        set { self[MelonServicesKey.self] = newValue }
    }
}
