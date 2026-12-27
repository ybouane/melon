import XCTest
@testable import MelonKit

final class ContentSearchTests: XCTestCase {
    func testFiltersAreSplitOnCommasOutsideBraces() {
        XCTAssertEqual(FsGrepOptions.split(" src, *.{ts,tsx} ,, dist "), ["src", "*.{ts,tsx}", "dist"])
        var o = FsGrepOptions()
        o.types = ["ts", "md"]
        o.include = "src"
        XCTAssertEqual(o.included, [".md", ".ts", "src"])
    }

    func testLaterMatchesJoinTheirFile() {
        func match(_ path: String, _ line: Int) -> FsGrepState.Match { .init(path: path, line: line, column: 1, text: "", ranges: []) }
        var files: [FsGrepFile] = []
        FsGrepFile.add([match("a", 1), match("b", 2)], to: &files)
        FsGrepFile.add([match("a", 3)], to: &files)
        XCTAssertEqual(files.map(\.path), ["a", "b"])
        XCTAssertEqual(files[0].matches.map(\.line), [1, 3])
    }
}
