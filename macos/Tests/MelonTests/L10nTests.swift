import XCTest
@testable import Melon

final class L10nTests: XCTestCase {
    func testPicksTheFirstLanguageMelonSpeaks() {
        XCTAssertEqual(L10n.pick(["nl-BE", "fr-BE", "en-US"]), "fr")
        XCTAssertEqual(L10n.pick(["zh-Hant-TW", "ja-JP"]), "ja")
        XCTAssertEqual(L10n.pick(["zh-Hans-CN"]), "zh-Hans")
        XCTAssertEqual(L10n.pick(["pt-PT"]), "pt-BR")
        XCTAssertEqual(L10n.pick(["sv"]), "en")
    }

    func testFillsPlaceholdersAndFallsBackToEnglish() {
        XCTAssertEqual(L10n.translate("Open {name}", ["name": "{name}"], in: ["Open {name}": "Ouvrir {name}"]), "Ouvrir {name}")
        XCTAssertEqual(L10n.translate("Close {name}", ["name": "A"], in: [:]), "Close A")
        XCTAssertEqual(L10n.fill("{ {x} }", ["x": 1]), "{ 1 }")
    }

    func testPluralForms() {
        let ru: [String: Any] = ["{count} tabs": ["one": "{count} вкладка", "few": "{count} вкладки", "many": "{count} вкладок"]]
        XCTAssertEqual([1, 3, 5, 11, 21].map { L10n.plural($0, "{count} tab", "{count} tabs", [:], in: ru, language: "ru") },
                       ["1 вкладка", "3 вкладки", "5 вкладок", "11 вкладок", "21 вкладка"])
        XCTAssertEqual([0, 1, 2, 5, 11, 100].map { L10n.category($0, "ar") }, ["zero", "one", "two", "few", "many", "other"])
        XCTAssertEqual(L10n.plural(1, "{count} tab", "{count} tabs", [:], in: [:], language: "en"), "1 tab")
        XCTAssertEqual(L10n.plural(2, "{count} tab", "{count} tabs", [:], in: [:], language: "en"), "2 tabs")
    }

    func testOnlyAChoiceMelonMadeIsUndone() {
        let name = "melon.l10n.test", defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set(["de"], forKey: "AppleLanguages")   // chosen in System Settings
        L10n.apply(choice: "system", to: defaults)
        XCTAssertEqual(defaults.persistentDomain(forName: name)?["AppleLanguages"] as? [String], ["de"])
        L10n.apply(choice: "ar", to: defaults)
        L10n.apply(choice: "system", to: defaults)
        XCTAssertNil(defaults.persistentDomain(forName: name)?["AppleLanguages"])
    }
}
