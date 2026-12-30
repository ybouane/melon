import Foundation
import MelonKit

/// The plan-usage meter's words and choices, without any view.
enum AgentPlanFormat {
    static var names: [String: String] { [
        "five_hour": L("5-hour limit"), "primary": L("5-hour limit"), "seven_day": L("Weekly limit"), "secondary": L("Weekly limit"),
        "seven_day_opus": L("Weekly · Opus"), "seven_day_sonnet": L("Weekly · Sonnet"), "monthly": L("Monthly limit"),
    ] }
    static let order = ["five_hour", "primary", "seven_day", "secondary", "seven_day_opus", "seven_day_sonnet", "monthly"]

    /// The one the ring shows: weekly first, else monthly, else the 5-hour window.
    static func headline(_ limits: [AgentCatalog.PlanLimit]) -> AgentCatalog.PlanLimit? {
        for w in ["seven_day", "secondary", "monthly", "five_hour", "primary"] { if let l = limits.first(where: { $0.window == w }) { return l } }
        return limits.first
    }

    /// The context window's share (0–1), when this conversation reported it.
    static func contextUsed(tokens: Int?, window: Int?) -> Double? {
        guard let t = tokens, t > 0 else { return nil }
        return min(1, Double(t) / Double(max(1, window ?? 200_000)))
    }

    static func sorted(_ limits: [AgentCatalog.PlanLimit]) -> [AgentCatalog.PlanLimit] {
        limits.sorted { (order.firstIndex(of: $0.window) ?? 99) < (order.firstIndex(of: $1.window) ?? 99) }
    }

    static func pct(_ used: Double) -> Int { Int((used * 100).rounded()) }
    static func k(_ n: Int) -> String { n >= 1000 ? "\(Int((Double(n) / 1000).rounded()))k" : "\(n)" }

    /// "Updated just now" / "Updated 12 min ago" / "Updated at 3:40 PM".
    static func updated(_ at: Date) -> String {
        let d = -at.timeIntervalSinceNow
        if d < 60 { return L("Updated just now") }
        if d < 3600 { return L("Updated {value} min ago", ["value": Int(d / 60)]) }
        if d < 86_400 { return L("Updated at {value}", ["value": at.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.locale))]) }
        return L("Updated {value}", ["value": at.formatted(.dateTime.weekday(.abbreviated).hour().minute().locale(L10n.locale))])
    }

    static func resets(_ at: Date) -> String {
        let d = at.timeIntervalSinceNow
        if d <= 0 { return L("Resets now") }
        if d < 3600 { return L("Resets in {value} min", ["value": max(1, Int(d / 60))]) }
        if d < 86_400 { return L("Resets at {value}", ["value": at.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(L10n.locale))]) }
        return L("Resets {value}", ["value": at.formatted(.dateTime.weekday(.abbreviated).hour().minute().locale(L10n.locale))])
    }
}
