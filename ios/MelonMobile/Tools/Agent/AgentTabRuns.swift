import Foundation

/// The run a tab shows when the phone started a new session in it (the desktop's tab keeps its own).
enum AgentTabRuns {
    private static let key = "melon.agentTabRuns"
    static func run(for tabId: String) -> String? { (UserDefaults.standard.dictionary(forKey: key) as? [String: String])?[tabId] }
    static func set(_ runId: String, for tabId: String) {
        var all = (UserDefaults.standard.dictionary(forKey: key) as? [String: String]) ?? [:]
        all[tabId] = runId
        UserDefaults.standard.set(all, forKey: key)
    }
}
