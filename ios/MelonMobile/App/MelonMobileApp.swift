import SwiftUI
import MelonKit

@main
struct MelonMobileApp: App {
    @State private var model: AppModel = .launch()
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
