import Foundation
#if !os(Android)
import Observation
#endif

/// Translations on iPhone, iPad and Android (docs/I18N.md). The English text is the key in the shared catalogs
/// (packages/i18n/locales/<code>.json, shipped inside the apps); anything missing shows in English.
public enum L10n {
    /// Each under its own name, as the Language setting lists them.
    public static let languages: [(code: String, name: String)] = [
        ("en", "English"), ("fr", "Français"), ("es", "Español"), ("pt-BR", "Português (Brasil)"), ("de", "Deutsch"),
        ("ru", "Русский"), ("zh-Hans", "简体中文"), ("ja", "日本語"), ("ar", "العربية"),
    ]

    /// The first of these preferences that Melon speaks.
    public static func pick(_ preferred: [String]) -> String {
        for tag in preferred {
            let parts = tag.lowercased().split { $0 == "-" || $0 == "_" }.map(String.init)
            guard let base = parts.first else { continue }
            if base == "zh" {
                // Only Simplified Chinese: a Traditional reader is better served by their next preference.
                if parts.dropFirst().contains(where: { ["hant", "tw", "hk", "mo"].contains($0) }) { continue }
                return "zh-Hans"
            }
            if base == "pt" { return "pt-BR" }
            if let found = languages.first(where: { $0.code == base }) { return found.code }
        }
        return "en"
    }

    public enum Entry: Sendable, Equatable {
        case text(String)
        case plural([String: String])
    }

    struct Catalog: Sendable {
        var language = "en"
        var entries: [String: Entry] = [:]
    }

    private final class Store: @unchecked Sendable {
        let lock = NSLock()
        var catalog: Catalog?
    }
    private static let store = Store()

    static func parse(_ data: Data?) -> [String: Entry] {
        guard let data, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return object.compactMapValues { value in
            if let text = value as? String { return .text(text) }
            return (value as? [String: String]).map(Entry.plural)
        }
    }

    /// Android hands over the catalog it read from its assets.
    public static func load(language: String, data: Data?) {
        let catalog = Catalog(language: language, entries: parse(data))
        store.lock.withLock { store.catalog = catalog }
    }

    #if !os(Android)
    /// Read by every lookup, so the SwiftUI views that show text draw again when the language changes. (Android
    /// recreates its activity instead.)
    @Observable final class Changes: @unchecked Sendable { var count = 0 }
    private static let changes = Changes()

    /// Switches the language of the running iPhone or iPad app (Settings ▸ Language).
    @MainActor public static func use(language: String) {
        let catalog = bundled(language)
        store.lock.withLock { store.catalog = catalog }
        changes.count += 1
    }

    private static func bundled(_ language: String) -> Catalog {
        var catalog = Catalog(language: language)
        if let url = Bundle.main.url(forResource: language, withExtension: "json", subdirectory: "locales") {
            catalog.entries = parse(try? Data(contentsOf: url))
        }
        return catalog
    }
    #endif

    /// For dates, numbers and sizes: the app's language with the device's region. `Locale.current` stays what it was
    /// when the app opened.
    public static var locale: Locale {
        let language = language
        let device = Locale.current
        if device.identifier.hasPrefix(language.prefix(2)) { return device }
        return Locale(identifier: device.region.map { "\(language)_\($0.identifier)" } ?? language)
    }

    /// A file size in the app's language.
    public static func bytes(_ n: Int64) -> String {
        #if os(Android)
        // Android's Foundation writes the units in English only, so they are looked up like any other words.
        let steps: [(Double, Int)] = [(1e9, 2), (1e6, 1), (1e3, 0)]
        let step = steps.first { Double(n) >= $0.0 }
        let number = NumberFormatter()
        number.locale = locale
        number.numberStyle = .decimal
        number.maximumFractionDigits = step?.1 ?? 0
        let value = Double(n) / (step?.0 ?? 1)
        let size = number.string(from: NSNumber(value: value)) ?? "\(Int(value))"
        switch step?.0 {
        case 1e9: return L("{size} GB", ["size": size])
        case 1e6: return L("{size} MB", ["size": size])
        case 1e3: return L("{size} KB", ["size": size])
        default: return L("{size} bytes", ["size": size])
        }
        #else
        n.formatted(.byteCount(style: .file).locale(locale))
        #endif
    }

    private static var current: Catalog {
        #if !os(Android)
        _ = changes.count
        #endif
        return store.lock.withLock {
            if let catalog = store.catalog { return catalog }
            #if os(Android)
            let catalog = Catalog()
            #else
            // The system's choice, or the one made for Melon (both arrive in `preferredLanguages`).
            let catalog = bundled(pick(Locale.preferredLanguages))
            #endif
            store.catalog = catalog
            return catalog
        }
    }

    public static var language: String { current.language }
    public static var isRightToLeft: Bool { language == "ar" }

    static func fill(_ text: String, _ values: [String: Any]) -> String {
        guard !values.isEmpty, text.contains("{") else { return text }
        var result = ""
        var rest = Substring(text)
        while let open = rest.firstIndex(of: "{") {
            result += rest[..<open]
            let after = rest[rest.index(after: open)...]
            if let close = after.firstIndex(of: "}"), let value = values[String(after[..<close])] {
                result += "\(value)"
                rest = after[after.index(after: close)...]
            } else {
                result += "{"
                rest = after
            }
        }
        return result + rest
    }

    /// The CLDR plural category of a whole number in one of Melon's languages.
    static func category(_ count: Int, _ language: String) -> String {
        let n = abs(count), ten = n % 10, hundred = n % 100
        switch language {
        case "zh-Hans", "ja": return "other"
        case "fr", "pt-BR": return n < 2 ? "one" : "other"
        case "ru":
            if ten == 1, hundred != 11 { return "one" }
            if (2...4).contains(ten), !(12...14).contains(hundred) { return "few" }
            return "many"
        case "ar":
            if n == 0 { return "zero" }
            if n == 1 { return "one" }
            if n == 2 { return "two" }
            if (3...10).contains(hundred) { return "few" }
            return hundred >= 11 ? "many" : "other"
        default: return n == 1 ? "one" : "other"
        }
    }

    static func translate(_ english: String, _ values: [String: Any], in catalog: Catalog) -> String {
        if case .text(let text) = catalog.entries[english] { return fill(text, values) }
        return fill(english, values)
    }

    static func translate(_ count: Int, _ one: String, _ other: String, _ values: [String: Any], in catalog: Catalog) -> String {
        var values = values
        if values["count"] == nil { values["count"] = count }
        if case .plural(let forms) = catalog.entries[other], let form = forms[category(count, catalog.language)] ?? forms["other"] {
            return fill(form, values)
        }
        return fill(count == 1 ? one : other, values)
    }

    fileprivate static func current(_ english: String, _ values: [String: Any]) -> String { translate(english, values, in: current) }
    fileprivate static func current(_ count: Int, _ one: String, _ other: String, _ values: [String: Any]) -> String {
        translate(count, one, other, values, in: current)
    }
}

/// `L("Open {name}", ["name": name])`.
public func L(_ english: String, _ values: [String: Any] = [:]) -> String { L10n.current(english, values) }

/// `LN(count, "{count} tab", "{count} tabs")`: the English plural text is the key.
public func LN(_ count: Int, _ one: String, _ other: String, _ values: [String: Any] = [:]) -> String {
    L10n.current(count, one, other, values)
}
