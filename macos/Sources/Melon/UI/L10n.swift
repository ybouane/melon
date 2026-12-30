import AppKit
import Observation

/// The shell's translations (docs/I18N.md): the catalogs the web tools use (packages/i18n/locales), shipped in the app
/// as Resources/i18n/<code>.json. The English text is the key; anything missing shows in English.
enum L10n {
    static let languages: [(code: String, name: String)] = [
        ("en", "English"), ("fr", "Français"), ("es", "Español"), ("pt-BR", "Português (Brasil)"), ("de", "Deutsch"),
        ("ru", "Русский"), ("zh-Hans", "简体中文"), ("ja", "日本語"), ("ar", "العربية"),
    ]

    /// The stored choice: a code, or "system". A change applies at once (LanguageSwitch).
    static let choiceKey = "melon.language"
    static var choice: String {
        // `AppDefaults.store`, and AppleLanguages only in the real app: a test copy shares Melon's bundle id, so
        // what it wrote to `.standard` would change the language of the installed app.
        get { AppDefaults.store.string(forKey: choiceKey) ?? "system" }
        set {
            AppDefaults.store.set(newValue, forKey: choiceKey)
            if AppDefaults.store === UserDefaults.standard { apply(choice: newValue, to: .standard) }
            reload()
        }
    }

    /// What is spoken now: read from any thread, replaced whole when the choice changes.
    private struct State { var language: String; var catalog: [String: Any] }
    private static let lock = NSLock()
    private static var state: State = { let l = resolved(); return State(language: l, catalog: load(l, from: directory)) }()
    private static func current() -> State {
        track()
        lock.lock(); defer { lock.unlock() }
        return state
    }

    static var language: String { current().language }
    /// The language Melon opened in: what macOS's own menus and windows keep until the next start.
    static let launchLanguage: String = language

    static var isRightToLeft: Bool { language == "ar" }

    /// For dates and numbers: the system's own when it already speaks Melon's language.
    static var locale: Locale {
        let l = language
        if Locale.current.identifier.hasPrefix(l.prefix(2)) { return .current }
        return Locale(identifier: Locale.current.regionCode.map { "\(l)_\($0)" } ?? l)
    }

    private static func resolved() -> String {
        if choice != "system" { return pick([choice]) }
        if let test = ProcessInfo.processInfo.environment["MELON_UI_language"] { return pick([test]) }
        return pick(systemLanguages)
    }

    static var systemLanguages: [String] { UserDefaults.standard.stringArray(forKey: "AppleLanguages") ?? Locale.preferredLanguages }

    /// Redraws every SwiftUI view that asked for a translation (macOS 14 and later; 13 needs a restart).
    @available(macOS 14.0, *)
    @Observable final class Changes { var generation = 0; static let shared = Changes() }
    private static func track() {
        if #available(macOS 14.0, *) { _ = Changes.shared.generation }
    }
    static var appliesAtOnce: Bool { if #available(macOS 14.0, *) { return true } else { return false } }

    static let didChange = Notification.Name("melonLanguageChanged")

    /// Speak the language the choice now means. The old catalog goes with the notification, to re-title what was stored.
    private static func reload() {
        guard appliesAtOnce else { return }
        let next = resolved(), old = current()
        guard next != old.language else { return }
        let catalog = load(next, from: directory)
        lock.lock(); state = State(language: next, catalog: catalog); lock.unlock()
        setenv("MELON_LANGUAGE", next, 1)
        LayoutMirror.set(next == "ar")
        if #available(macOS 14.0, *) { Changes.shared.generation += 1 }
        NotificationCenter.default.post(name: didChange, object: nil, userInfo: ["previous": old.catalog])
    }

    /// A title Melon wrote itself in the previous language, in this one; anything else is returned as it is.
    static func retranslated(_ title: String, from previous: [String: Any]) -> String {
        let english = previous.first { ($0.value as? String) == title }?.key ?? title
        return current().catalog[english] as? String ?? english
    }

    /// The first of `preferred` that Melon speaks (as `pickLanguage` in packages/i18n).
    static func pick(_ preferred: [String]) -> String {
        for tag in preferred {
            let parts = tag.lowercased().split(whereSeparator: { $0 == "-" || $0 == "_" }).map(String.init)
            guard let base = parts.first else { continue }
            if base == "zh" {
                // Only Simplified Chinese: a Traditional reader is better served by their next preference.
                if parts.contains(where: { ["hant", "tw", "hk", "mo"].contains($0) }) { continue }
                return "zh-Hans"
            }
            if base == "pt" { return "pt-BR" }
            if let found = languages.first(where: { $0.code == base }) { return found.code }
        }
        return "en"
    }

    private static let appliedKey = "melon.language.appleLanguages"

    /// AppKit, SwiftUI and Chromium take their language (and right-to-left layout) from AppleLanguages. Only a value
    /// Melon set itself is removed: macOS stores its own per-app language choice under the same key.
    static func apply(choice: String, to defaults: UserDefaults) {
        if choice == "system" {
            if defaults.bool(forKey: appliedKey) { defaults.removeObject(forKey: "AppleLanguages"); defaults.removeObject(forKey: appliedKey) }
        } else {
            defaults.set([choice], forKey: "AppleLanguages")
            defaults.set(true, forKey: appliedKey)
        }
    }

    /// Listing Arabic as a localization translates AppKit's own items but doesn't mirror the layout. These ask for that,
    /// as launch arguments would: for this run only, never stored.
    static func mirrorIfRightToLeft() {
        guard isRightToLeft else { return }
        var arguments = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)
        arguments["AppleTextDirection"] = "YES"
        arguments["NSForceRightToLeftWritingDirection"] = "YES"
        UserDefaults.standard.setVolatileDomain(arguments, forName: UserDefaults.argumentDomain)
    }

    private static var directory: URL? {
        if let dir = ProcessInfo.processInfo.environment["MELON_I18N_DIR"] { return URL(fileURLWithPath: dir) }
        return Bundle.main.resourceURL?.appendingPathComponent("i18n")
    }

    static func load(_ language: String, from directory: URL?) -> [String: Any] {
        guard language != "en", let file = directory?.appendingPathComponent("\(language).json"),
              let data = try? Data(contentsOf: file),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return json
    }

    /// Fills `{name}` placeholders. One pass: a value that looks like a placeholder stays as it is.
    static func fill(_ text: String, _ vars: [String: Any]) -> String {
        guard !vars.isEmpty else { return text }
        var out = ""
        var rest = text[...]
        while let open = rest.firstIndex(of: "{") {
            out += rest[..<open]
            rest = rest[open...]
            if let close = rest.firstIndex(of: "}"), let value = vars[String(rest[rest.index(after: rest.startIndex)..<close])] {
                out += String(describing: value)
                rest = rest[rest.index(after: close)...]
            } else {
                out += "{"
                rest = rest.dropFirst()
            }
        }
        return out + rest
    }

    /// The CLDR category of a whole number.
    static func category(_ n: Int, _ language: String) -> String {
        let n = abs(n), ten = n % 10, hundred = n % 100
        switch language {
        case "ja", "zh-Hans": return "other"
        case "fr", "pt-BR": return n <= 1 ? "one" : "other"
        case "ru":
            if ten == 1 && hundred != 11 { return "one" }
            return (2...4).contains(ten) && !(12...14).contains(hundred) ? "few" : "many"
        case "ar":
            if n <= 2 { return ["zero", "one", "two"][n] }
            if (3...10).contains(hundred) { return "few" }
            return hundred >= 11 ? "many" : "other"
        default: return n == 1 ? "one" : "other"
        }
    }

    static func translate(_ english: String, _ vars: [String: Any], in catalog: [String: Any]) -> String {
        fill(catalog[english] as? String ?? english, vars)
    }

    static func plural(_ count: Int, _ one: String, _ other: String, _ vars: [String: Any],
                       in catalog: [String: Any], language: String) -> String {
        let all = vars.merging(["count": count]) { given, _ in given }
        if let forms = catalog[other] as? [String: String], let form = forms[category(count, language)] ?? forms["other"] {
            return fill(form, all)
        }
        return fill(count == 1 ? one : other, all)
    }

    /// The placeholder title of a tab with nothing in it: saved and synced titles may be in English or in this language.
    static func isNewTab(_ title: String) -> Bool { newTabNames.contains(title) }
    private static let newTabNames = spellings(["New Tab"])

    /// Each name as every language writes it: a title stored or reported before a language change is in another one.
    static func spellings(_ english: [String]) -> Set<String> {
        languages.reduce(into: Set(english)) { names, language in
            let catalog = load(language.code, from: directory)
            for name in english { if let word = catalog[name] as? String { names.insert(word) } }
        }
    }

    static func t(_ english: String, _ vars: [String: Any] = [:]) -> String { translate(english, vars, in: current().catalog) }

    static func tn(_ count: Int, _ one: String, _ other: String, _ vars: [String: Any] = [:]) -> String {
        let now = current()
        return plural(count, one, other, vars, in: now.catalog, language: now.language)
    }
}

/// Right-to-left switched while running. AppKit reads the app's direction once, at launch, so after a change Melon
/// answers for it itself: views, menus and the window buttons follow. Untouched until the first change.
enum LayoutMirror {
    private static var installed = false
    private static var rightToLeft = false

    static func set(_ rtl: Bool) {
        rightToLeft = rtl
        var arguments = UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)
        arguments["AppleTextDirection"] = rtl ? "YES" : nil
        arguments["NSForceRightToLeftWritingDirection"] = rtl ? "YES" : nil
        UserDefaults.standard.setVolatileDomain(arguments, forName: UserDefaults.argumentDomain)
        guard !installed else { return }
        installed = true
        answer(NSApplication.self, "userInterfaceLayoutDirection")
        answer(object_getClass(NSApplication.self), "_defaultUserInterfaceLayoutDirection")
        answer(NSWindow.self, "windowTitlebarLayoutDirection")
    }

    private static func answer(_ cls: AnyClass?, _ name: String) {
        guard let cls, let method = class_getInstanceMethod(cls, NSSelectorFromString(name)) else { return }
        let block: @convention(block) (AnyObject) -> Int = { _ in rightToLeft ? 1 : 0 }
        method_setImplementation(method, imp_implementationWithBlock(block))
    }
}

/// `t("Open {name}", ["name": name])`.
func t(_ english: String, _ vars: [String: Any] = [:]) -> String { L10n.t(english, vars) }

/// `tn(count, "{count} tab", "{count} tabs")`: the English plural text is the key.
func tn(_ count: Int, _ one: String, _ other: String, _ vars: [String: Any] = [:]) -> String { L10n.tn(count, one, other, vars) }
