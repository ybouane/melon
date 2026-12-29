import XCTest
@testable import MelonKit

final class L10nTests: XCTestCase {
    func testPicksTheFirstLanguageMelonSpeaks() {
        XCTAssertEqual(L10n.pick(["nl-BE", "fr-BE", "en-US"]), "fr")
        XCTAssertEqual(L10n.pick(["zh-Hant-TW", "ja-JP"]), "ja")
        XCTAssertEqual(L10n.pick(["zh-Hans-CN"]), "zh-Hans")
        XCTAssertEqual(L10n.pick(["pt-PT"]), "pt-BR")
        XCTAssertEqual(L10n.pick(["ar_EG"]), "ar")
        XCTAssertEqual(L10n.pick(["sv"]), "en")
    }

    func testFillsPlaceholdersAndFallsBackToEnglish() {
        let catalog = L10n.Catalog(language: "fr", entries: L10n.parse(Data(#"{"Open {name}": "Ouvrir {name}"}"#.utf8)))
        XCTAssertEqual(L10n.translate("Open {name}", ["name": "{x}"], in: catalog), "Ouvrir {x}")
        XCTAssertEqual(L10n.translate("Close {name}", ["name": "A"], in: catalog), "Close A")
        XCTAssertEqual(L10n.translate("{a} of {b}", ["b": 2], in: catalog), "{a} of 2")
    }

    func testPluralForms() {
        let data = Data(#"{"{count} tabs": {"one": "{count} вкладка", "few": "{count} вкладки", "many": "{count} вкладок"}}"#.utf8)
        let catalog = L10n.Catalog(language: "ru", entries: L10n.parse(data))
        XCTAssertEqual([1, 3, 5, 11, 21].map { L10n.translate($0, "{count} tab", "{count} tabs", [:], in: catalog) },
                       ["1 вкладка", "3 вкладки", "5 вкладок", "11 вкладок", "21 вкладка"])
        XCTAssertEqual(L10n.translate(1, "{count} tab", "{count} tabs", [:], in: .init()), "1 tab")
        XCTAssertEqual([0, 1, 2, 3, 11, 100].map { L10n.category($0, "ar") }, ["zero", "one", "two", "few", "many", "other"])
    }
}
