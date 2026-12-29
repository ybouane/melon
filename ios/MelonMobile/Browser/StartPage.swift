import Foundation
import MelonKit

/// The new-tab screen's and the address field's rules that need no UI (the Android app links this file).
@MainActor
enum StartPage {
    /// `MELON_DEMO_QUIET=1` (demo, debug builds): the start page without the demo's agents (an App Store screenshot of the
    /// bare page).
    static var demoQuiet: Bool {
        #if DEBUG
        ProcessInfo.processInfo.environment["MELON_DEMO_QUIET"] == "1"
        #else
        false
        #endif
    }

    /// Agents first (one that needs you, is working or finished something you haven't seen, then the ones you used last).
    static func agents(_ model: AppModel) -> [AgentThreadSummary] {
        model.isPrivateSelected || demoQuiet ? [] : model.agentActivity.recent(limit: 3)
    }

    /// Then the pages you had open: five rows at most with the agents above.
    static func recentTabs(_ model: AppModel, agentRows: Int) -> [LocalTab] {
        if model.isPrivateSelected { return [] }
        return Array(model.phone.sortedTabs.sorted { $0.lastOpened > $1.lastOpened }.prefix(max(2, 5 - agentRows)))
    }

    /// "Claude Code · Needs you · Website".
    static func agentDetail(_ a: AgentThreadSummary, model: AppModel) -> String {
        let who = agentProviderName(a.provider)
        let state = AgentStatusText.label(a.status) ?? (a.lastTurnStatus == "failed" ? L("Failed") : L("Idle"))
        return [who, state, model.name(for: a.spaceId)].joined(separator: " · ")
    }

    static func title(_ model: AppModel) -> String {
        model.isPrivateSelected ? L("Private") : (model.isPhoneSelected ? "Melon" : model.name(for: model.selectedSpaceId))
    }

    static func placeholder(_ model: AppModel, agentMode: Bool) -> String {
        if agentMode { return L("Ask the agent…") }
        if model.isPrivateSelected { return L("Search privately") }
        return model.selectedSpaceHasTools ? L("Search, address, or > command") : L("Search or enter address")
    }

    /// The tools offered under the field in a Space. A Space without a computer to open still has its notes.
    static func toolStrip(_ model: AppModel) -> [ToolKind] {
        guard model.selectedSpaceHasTools || model.spaceHasNotes(model.selectedSpaceId) else { return [] }
        return SuggestionEngine.tools.map(\.kind).filter { model.selectedSpaceHasTools || $0 == .notes }
    }

    static func toolLabel(_ kind: ToolKind) -> String {
        kind == .agents ? L("Agent") : (kind == .terminal ? L("Terminal") : kind.title)
    }

    /// The Space's terminals already open on its computer, offered before starting a new one here, so this device picks up
    /// that shell instead of listing a second "Terminal" next to it.
    static func openTerminals(_ model: AppModel) -> [SyncedTab] {
        Array(model.directory.tabs(in: model.selectedSpaceId)
            .filter { $0.toolKind == .terminal && !$0.isPhoneOnly && $0.content.terminalSid != nil }
            .prefix(4))
    }

    static func terminalChoiceMessage() -> String {
        (ThisDevice.isPad ? (ThisDevice.isApple ? L("This Space already has a terminal open. Pick it up, or start a new one that only this iPad lists.") : L("This Space already has a terminal open. Pick it up, or start a new one that only this tablet lists.")) : L("This Space already has a terminal open. Pick it up, or start a new one that only this phone lists."))
    }

    /// Goes where a page suggestion points. False for the ones that start a tool or an agent, which the field handles.
    static func open(_ s: Suggestion, typed: String, model: AppModel) -> Bool {
        switch s.kind {
        case .open(let url): model.go(to: url, httpFallback: s.id == "open" ? URLInput.httpFallback(for: typed, url: url) : nil)
        case .history(let url), .favorite(let url): model.go(to: url)
        case .search(let q): model.go(to: model.phone.settings.searchEngine.url(for: q))
        case .switchTo(let ref): model.open(ref)
        case .syncedTab(let id): if let t = model.directory.tab(id: id) { model.open(synced: t) }
        case .newTool, .agentMode, .agent, .runCommand: return false
        }
        return true
    }
}
