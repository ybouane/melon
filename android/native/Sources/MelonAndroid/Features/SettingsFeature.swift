import Foundation
import MelonKit
import Observation

/// The Swift side of settings, account, sync, pairing, servers, passwords and Space settings: its topics and actions.
enum SettingsFeature {
    static func register() {
        PlatformSetup.register()
        ServerFeature.register()
        AccountFeature.register()
        PairFeature.register()
        SpaceSettingsFeature.register()
        registerGeneral()
        followLifecycle()
    }

    private static var model: AppModel { AppHost.model! }

    // MARK: Settings

    struct State: Encodable {
        struct Engine: Encodable { var id: String; var title: String }
        var account: String
        var sync: String
        /// Nil until this device holds the sync key.
        var passwords: Int?
        var servers: [ServerFeature.Row]
        var accountServers: [ServerFeature.Row]
        var engine: String
        var engines: [Engine]
        var suggestions: Bool
        var tint: Bool
        var autoArchive: Bool
        var spaceName: String
        var demo: Bool
    }

    /// `SearchSuggestions.enabled` is in UserDefaults, which Observation doesn't see.
    private static func registerGeneral() {
        Bridge.topic("settings") {
            let m = model
            let servers = ServerList.servers(m)
            return State(
                account: SettingsText.account(m), sync: SettingsText.sync(m.directory.syncStatus),
                passwords: m.services?.vault.state == .ready ? m.services?.vault.passwords.count ?? 0 : nil,
                servers: servers.filter(\.pairedHere).map(ServerFeature.row), accountServers: servers.filter { !$0.pairedHere }.map(ServerFeature.row),
                engine: m.phone.settings.searchEngine.rawValue, engines: SearchEngine.allCases.map { .init(id: $0.rawValue, title: $0.title) },
                suggestions: SearchSuggestions.enabled, tint: m.phone.settings.tintBrowserChrome, autoArchive: m.phone.settings.autoArchive,
                spaceName: ThisDevice.spaceName, demo: m.isDemo)
        }
        struct Value: Decodable { var on: Bool }
        struct Engine: Decodable { var id: String }
        Bridge.action("settings.engine") { (p: Engine) in
            if let e = SearchEngine(rawValue: p.id) { model.phone.settings.searchEngine = e }
        }
        Bridge.action("settings.suggestions") { (p: Value) in
            UserDefaults.standard.set(p.on, forKey: SearchSuggestions.settingKey)
            DefaultsStore.save()
            Bridge.refresh("settings")
        }
        Bridge.action("settings.tint") { (p: Value) in model.phone.settings.tintBrowserChrome = p.on }
        Bridge.action("settings.autoArchive") { (p: Value) in model.phone.settings.autoArchive = p.on }
        Bridge.action("settings.clearHistory") { model.phone.clearHistory() }
    }

    // MARK: Lifecycle

    /// What iOS does in the app's and the root view's modifiers: follow agents as Spaces come and go, and let encrypted
    /// sync ask for the person on its own.
    private static func followLifecycle() {
        observe({ model.spaceIds }, initial: true) { _, _ in model.watchAgents() }

        observe({ needsKey }, initial: true) { _, needs in if needs { present(.syncKey) } }
        observe({ model.services?.vault.approvals.first?.id }, initial: false) { _, id in if id != nil { present(.approveDevice) } }
        observe({ model.services?.vault.heldDeletes ?? 0 }, initial: true) { old, n in
            if n > 0, (old ?? n) == 0 || (old ?? n) == n { prompts.askingAboutDeletes = !model.isDemo }
            if n == 0 { prompts.askingAboutDeletes = false }
        }

        struct Prompts: Encodable { var askingAboutDeletes: Bool; var heldDeletes: Int }
        Bridge.topic("vault.prompts") {
            Prompts(askingAboutDeletes: prompts.askingAboutDeletes, heldDeletes: model.services?.vault.heldDeletes ?? 0)
        }
        struct Answer: Decodable { var apply: Bool? }
        Bridge.action("vault.heldDeletes") { (p: Answer) in
            prompts.askingAboutDeletes = false
            if let apply = p.apply { model.services?.vault.answerHeldDeletes(apply: apply) }
        }
    }

    @Observable final class PromptState { var askingAboutDeletes = false }
    private static let prompts = PromptState()

    private static var needsKey: Bool {
        switch model.services?.vault.state {
        case .newRecoveryKey, .waitingForApproval, .changed: true
        default: false
        }
    }

    private static func present(_ sheet: AppSheet) {
        guard !model.isDemo, model.sheet == nil else { return }
        model.sheet = sheet
    }

    /// SwiftUI's `onChange(of:initial:)` for a value read from Observable models.
    private static func observe<T: Equatable & Sendable>(_ read: @escaping @MainActor () -> T, initial: Bool,
                                                         _ changed: @escaping @MainActor (T?, T) -> Void) {
        watch(read, Last<T>(), initial: initial, changed)
    }

    private static func watch<T: Equatable & Sendable>(_ read: @escaping @MainActor () -> T, _ last: Last<T>, initial: Bool,
                                                       _ changed: @escaping @MainActor (T?, T) -> Void) {
        let value = withObservationTracking { read() } onChange: {
            // The new value is there once this change has landed.
            Task { @MainActor in watch(read, last, initial: initial, changed) }
        }
        let old = last.value
        let first = !last.seen
        last.value = value
        last.seen = true
        if first ? initial : old != value { changed(old, value) }
    }

    @MainActor private final class Last<T> {
        var value: T?
        /// Apart from `value`, which is also nil when the value watched is.
        var seen = false
    }
}
