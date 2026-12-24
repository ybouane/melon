import Foundation
import MelonKit
import Observation

/// The running app: the same `AppModel` the iPhone app runs.
enum AppHost {
    static var model: AppModel!
    static var system = SystemState()

    static func start(_ options: StartOptions) {
        ThisDevice.isPad = options.tablet
        system.dark = options.dark
        model = AppModel.launch()
        AppFeature.register()
        ThemeFeature.register()
        ToolFeature.register()
        BrowserFeature.register()
        DrawerFeature.register()
        SettingsFeature.register()
        AgentFeature.register()
        TerminalFeature.register()
        FilesFeature.register()
        GitFeature.register()
        NotesFeature.register()
        PadFeature.register()
    }
}

/// What only Kotlin knows about the device, kept observable for the topics that depend on it.
@Observable
final class SystemState {
    var dark = false
}
