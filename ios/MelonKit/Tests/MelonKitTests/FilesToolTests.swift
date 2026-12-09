import Foundation
import Testing
@testable import MelonKit

// MARK: - Tokenizer

/// The highlighted spans of `text` as (substring, kind), in order.
private func spans(_ lang: SyntaxLanguage, _ text: String) -> [(String, SyntaxKind)] {
    let ns = text as NSString
    return SyntaxHighlighter(language: lang).tokens(in: text).map { (ns.substring(with: $0.range), $0.kind) }
}

private func kind(of piece: String, _ lang: SyntaxLanguage, _ text: String) -> SyntaxKind? {
    spans(lang, text).first(where: { $0.0 == piece })?.1
}

private func kinds(_ lang: SyntaxLanguage, _ text: String) -> [String: SyntaxKind] {
    var d: [String: SyntaxKind] = [:]
    for (s, k) in spans(lang, text) where d[s] == nil { d[s] = k }
    return d
}

@Suite struct TokenizerTests {
    @Test func swiftBasics() {
        let src = """
        import SwiftUI
        /* outer /* nested */ still comment */
        @MainActor struct Card: View { // trailing
            let title = "He said \\"hi\\" \\(name)"
            var n = 0x1F + 1_000 + 3.5e-2
            #if DEBUG
        }
        """
        let k = kinds(.swift, src)
        #expect(k["import"] == .keyword)
        #expect(k["/* outer /* nested */ still comment */"] == .comment)
        #expect(k["@MainActor"] == .attribute)
        #expect(k["struct"] == .keyword)
        #expect(k["Card"] == .type)
        #expect(k["View"] == .type)
        #expect(k["// trailing"] == .comment)
        #expect(k["\"He said \\\"hi\\\" \\(name)\""] == .string)
        #expect(k["0x1F"] == .number)
        #expect(k["1_000"] == .number)
        #expect(k["3.5e-2"] == .number)
        #expect(k["#if"] == .attribute)
        #expect(k["title"] == nil)
    }

    @Test func swiftMultilineStringAndNestedCommentAcrossLines() {
        let src = "let s = \"\"\"\n  line \"quoted\"\n  \"\"\"\n/* a\n/* b */\nstill */ let x = 1"
        let sp = spans(.swift, src)
        #expect(sp.contains(where: { $0.0 == "  line \"quoted\"" && $0.1 == .string }))
        #expect(sp.contains(where: { $0.0 == "  \"\"\"" && $0.1 == .string }))
        #expect(sp.contains(where: { $0.0 == "still */" && $0.1 == .comment }))
        #expect(kind(of: "let", .swift, "still */ let x") == .keyword)
        // After the nested comment closes, code highlights again.
        #expect(sp.last?.0 == "1" && sp.last?.1 == .number)
    }

    @Test func templateLiterals() {
        let src = "const a = `x ${b + `inner ${c}`} y`;\nlet re = /a\\/b[/]+/gi; f(x / 2)"
        let sp = spans(.typescript, src)
        #expect(sp.first(where: { $0.0 == "const" })?.1 == .keyword)
        // The template's text and its nested template are strings; the code inside ${} is not.
        #expect(sp.contains(where: { $0.0 == "`x ${" && $0.1 == .string }))
        #expect(sp.contains(where: { $0.0 == "`inner ${" && $0.1 == .string }))
        #expect(!sp.contains(where: { $0.0.contains("b +") }))
        #expect(sp.contains(where: { $0.0.hasSuffix("} y`") && $0.1 == .string }))
        #expect(sp.contains(where: { $0.0 == ";" }) == false)
        #expect(sp.contains(where: { $0.0 == "/a\\/b[/]+/gi" && $0.1 == .regexp }))
        // Division is not a regex.
        #expect(!sp.contains(where: { $0.1 == .regexp && $0.0.hasPrefix("/ 2") }))
    }

    @Test func templateLiteralSpansLines() {
        let src = "const html = `\n<div>${user.name}</div>\n`;\nconst n = 1"
        let sp = spans(.javascript, src)
        #expect(sp.contains(where: { $0.0 == "<div>${" && $0.1 == .string }))
        #expect(sp.contains(where: { $0.0 == "}</div>" && $0.1 == .string }))
        #expect(sp.last?.0 == "1" && sp.last?.1 == .number)
        #expect(sp.filter { $0.0 == "const" }.count == 2)
    }

    @Test func jsonKeysAndValues() {
        let k = kinds(.json, #"{"name": "melon", "n": -1.5e3, "ok": true, "nil": null, "esc": "a\"b"}"#)
        #expect(k["\"name\""] == .attribute)
        #expect(k["\"melon\""] == .string)
        #expect(k["1.5e3"] == .number)
        #expect(k["true"] == .keyword)
        #expect(k["null"] == .keyword)
        #expect(k["\"a\\\"b\""] == .string)
    }

    @Test func pythonStringsAndDecorators() {
        let src = "@dataclass\ndef f(x: int) -> str:\n    \"\"\"Doc\n    more\"\"\"\n    return f\"{x}\" + r'\\d' # done\nTrue"
        let k = kinds(.python, src)
        #expect(k["@dataclass"] == .attribute)
        #expect(k["def"] == .keyword)
        #expect(k["int"] == .type)
        #expect(k["    more\"\"\""] == .string)
        #expect(k["f\"{x}\""] == .string)
        #expect(k["r'\\d'"] == .string)
        #expect(k["# done"] == .comment)
        #expect(k["True"] == .keyword)
    }

    @Test func goRustCFamilies() {
        let go = kinds(.go, "package main\nvar s = `raw\nstill raw` // c\nfunc f() error { return nil }")
        #expect(go["package"] == .keyword)
        #expect(go["still raw`"] == .string)
        #expect(go["error"] == .type)
        let rust = kinds(.rust, "#[derive(Debug)]\nfn f<'a>(s: &'a str) -> String { let c = 'x'; r#\"raw \"q\" \"# }")
        #expect(rust["#[derive(Debug)]"] == .attribute)
        #expect(rust["'a"] == .attribute)
        #expect(rust["'x'"] == .string)
        #expect(rust["r#\"raw \"q\" \"#"] == .string)
        #expect(rust["String"] == .type)
        let c = kinds(.c, "#include <stdio.h>\nint main(void) { char c = '\\n'; return 0; }")
        #expect(c["#include"] == .attribute)
        #expect(c["<stdio.h>"] == .string)
        #expect(c["int"] == .type)
        #expect(c["'\\n'"] == .string)
        let objc = kinds(.objc, "@interface Foo : NSObject\n@property NSString *s = @\"hi\";\n@end")
        #expect(objc["@interface"] == .keyword)
        #expect(objc["@\"hi\""] == .string)
    }

    @Test func shellAndDockerfile() {
        let sh = spans(.shell, "if [ -n \"$HOME\" ]; then echo 'it''s' # note\nfi\nurl=a#b")
        #expect(sh.contains(where: { $0.0 == "if" && $0.1 == .keyword }))
        #expect(sh.contains(where: { $0.0 == "$HOME" && $0.1 == .variable }))
        #expect(sh.contains(where: { $0.0 == "# note" && $0.1 == .comment }))
        #expect(!sh.contains(where: { $0.0 == "#b" })) // not a comment mid-word
        let df = kinds(.dockerfile, "FROM node:22 AS build\n# c\nRUN npm ci && echo $X")
        #expect(df["FROM"] == .keyword)
        #expect(df["RUN"] == .keyword)
        #expect(df["# c"] == .comment)
        #expect(df["$X"] == .variable)
    }

    @Test func markupAndCSS() {
        let html = spans(.html, "<!-- a\nb --><a href=\"/x\" data-x='1'>T &amp; U</a>")
        #expect(html.contains(where: { $0.0 == "b -->" && $0.1 == .comment }))
        #expect(html.contains(where: { $0.0 == "<a" && $0.1 == .tag }))
        #expect(html.contains(where: { $0.0 == "href" && $0.1 == .attribute }))
        #expect(html.contains(where: { $0.0 == "\"/x\"" && $0.1 == .string }))
        #expect(html.contains(where: { $0.0 == "&amp;" && $0.1 == .keyword }))
        let css = kinds(.scss, "$pad: 4px;\n.card:hover > a { color: #fff; margin: -2px 1.5em !important; } // c\n@media (x) {}")
        #expect(css["$pad"] == .variable)
        #expect(css[".card"] == .type)
        #expect(css[":hover"] == .keyword)
        #expect(css["a"] == .tag)
        #expect(css["color"] == .attribute)
        #expect(css["#fff"] == .number)
        #expect(css["-2px"] == .number)
        #expect(css["!important"] == .keyword)
        #expect(css["// c"] == .comment)
        #expect(css["@media"] == .keyword)
    }

    @Test func markdownYamlToml() {
        let md = spans(.markdown, "# Title\nSome `code` and **bold** [link](http://x)\n```swift\nlet x = 1\n```\n- item")
        #expect(md.contains(where: { $0.0 == "# Title" && $0.1 == .heading }))
        #expect(md.contains(where: { $0.0 == "`code`" && $0.1 == .string }))
        #expect(md.contains(where: { $0.0 == "**bold**" && $0.1 == .emphasis }))
        #expect(md.contains(where: { $0.0 == "[link]" && $0.1 == .link }))
        #expect(md.contains(where: { $0.0 == "let x = 1" && $0.1 == .string }))
        #expect(md.contains(where: { $0.0 == "-" && $0.1 == .keyword }))
        let y = spans(.yaml, "name: melon # c\nlist:\n  - 42\n  - \"q\"\nok: true\ntext: |\n  key: not a key\nnext: 1")
        #expect(y.contains(where: { $0.0 == "name" && $0.1 == .attribute }))
        #expect(y.contains(where: { $0.0 == "melon" && $0.1 == .string }))
        #expect(y.contains(where: { $0.0 == "# c" && $0.1 == .comment }))
        #expect(y.contains(where: { $0.0 == "42" && $0.1 == .number }))
        #expect(y.contains(where: { $0.0 == "true" && $0.1 == .keyword }))
        #expect(y.contains(where: { $0.0 == "  key: not a key" && $0.1 == .string }))
        #expect(y.contains(where: { $0.0 == "next" && $0.1 == .attribute }))
        let t = kinds(.toml, "[package]\nname = \"melon\" # c\nv = [1, 2]\ns = \"\"\"\nmulti\n\"\"\"\nok = false")
        #expect(t["[package]"] == .type)
        #expect(t["name"] == .attribute)
        #expect(t["\"melon\""] == .string)
        #expect(t["multi"] == .string)
        #expect(t["false"] == .keyword)
        #expect(t["ok"] == .attribute)
    }

    @Test func sqlIsCaseInsensitive() {
        let k = kinds(.sql, "SELECT id, 'it''s' FROM t -- c\nwhere n > 2")
        #expect(k["SELECT"] == .keyword)
        #expect(k["where"] == .keyword)
        #expect(k["-- c"] == .comment)
        #expect(k["2"] == .number)
    }

    @Test func everyLanguageLexesWithoutTrapping() {
        let junk = "a\"\\\n'`${/*<!--\"\"\"''' #[ r#\" \t\r\n}}}]]>-->*/`\n\u{1F600} é \0 x"
        for lang in SyntaxLanguage.allCases {
            _ = SyntaxHighlighter(language: lang).tokens(in: junk)
            _ = SyntaxHighlighter(language: lang).tokens(in: "")
        }
    }

    @Test func tokensAreOrderedAndInBounds() {
        let src = String(repeating: "let a = \"x\" /* y */ + 1 // z\n", count: 50)
        let n = (src as NSString).length
        for lang in SyntaxLanguage.allCases {
            var last = 0
            for t in SyntaxHighlighter(language: lang).tokens(in: src) {
                #expect(t.location >= last && t.length > 0 && t.location + t.length <= n)
                last = t.location + t.length
            }
        }
    }
}

// MARK: - Incremental document

@Suite struct SyntaxDocumentTests {
    /// Apply an edit the way NSTextStorage reports it, then reparse; tokens must equal a fresh full parse.
    private func check(_ lang: SyntaxLanguage, _ text: String, replace r: NSRange, with s: String) {
        let doc = SyntaxDocument(language: lang)
        doc.load(text)
        let m = NSMutableString(string: text)
        m.replaceCharacters(in: r, with: s)
        let newLen = (s as NSString).length
        doc.noteEdit(in: m, editedRange: NSRange(location: r.location, length: newLen), changeInLength: newLen - r.length)
        doc.reparse(m)
        let fresh = SyntaxDocument(language: lang)
        fresh.load(m as String)
        #expect(doc.lineStarts == fresh.lineStarts)
        #expect(doc.tokens(lines: 0..<doc.lineCount, in: m) == fresh.tokens(lines: 0..<fresh.lineCount, in: m))
    }

    @Test func editsMatchAFullParse() {
        let src = "let a = 1\n// two\nlet b = \"x\"\nfunc f() {\n  return a\n}\n"
        check(.swift, src, replace: NSRange(location: 0, length: 0), with: "/*")          // opens a comment over everything
        check(.swift, src, replace: NSRange(location: 4, length: 1), with: "abc\ndef")    // adds a line
        check(.swift, src, replace: NSRange(location: 8, length: 10), with: "")           // joins lines
        check(.swift, src, replace: NSRange(location: (src as NSString).length, length: 0), with: "x\n\n")
        check(.typescript, "const t = `a\n${b}\nc`;\nlet z = 2\n", replace: NSRange(location: 10, length: 1), with: "")
        check(.markdown, "# h\n```\ncode\n```\ntext\n", replace: NSRange(location: 4, length: 3), with: "")
    }

    @Test func reparseStopsWhereStatesConverge() {
        var lines = (0..<200).map { "let v\($0) = \($0)" }
        lines[100] = "/* c */"
        let src = lines.joined(separator: "\n")
        let doc = SyntaxDocument(language: .swift)
        doc.load(src)
        let m = NSMutableString(string: src)
        let at = doc.lineStarts[10]
        m.replaceCharacters(in: NSRange(location: at, length: 0), with: "x")
        doc.noteEdit(in: m, editedRange: NSRange(location: at, length: 1), changeInLength: 1)
        let changed = doc.reparse(m)!
        #expect(changed.lowerBound == 10)
        #expect(changed.upperBound <= 12)
    }

    @Test func lineLookup() {
        let doc = SyntaxDocument(language: .plain)
        doc.load("a\nbb\n\nccc")
        #expect(doc.lineStarts == [0, 2, 5, 6])
        #expect(doc.line(containing: 0) == 0)
        #expect(doc.line(containing: 1) == 0)
        #expect(doc.line(containing: 2) == 1)
        #expect(doc.line(containing: 5) == 2)
        #expect(doc.line(containing: 99) == 3)
        let snap = SyntaxDocument.parse(Array("a\nlonger line\n".utf16), language: .plain)
        #expect(snap.maxLineLength == 11)
        // Tabs count as 4 columns, wide characters as 2 (the no-wrap width).
        #expect(SyntaxDocument.parse(Array("\tab\n漢字".utf16), language: .plain).maxLineLength == 6)
    }
}

// MARK: - File kinds

@Suite struct FileTypeTests {
    @Test func byName() {
        #expect(FileTypes.kind(forPath: "a/b/View.swift") == .text(.swift))
        #expect(FileTypes.kind(forPath: "App.TSX") == .text(.typescript))
        #expect(FileTypes.kind(forPath: "Dockerfile") == .text(.dockerfile))
        #expect(FileTypes.kind(forPath: "web.Dockerfile") == .text(.dockerfile))
        #expect(FileTypes.kind(forPath: ".zshrc") == .text(.shell))
        #expect(FileTypes.kind(forPath: ".env.local") == .text(.ini))
        #expect(FileTypes.kind(forPath: "Makefile") == .text(.shell))
        #expect(FileTypes.kind(forPath: "photo.HEIC") == .image)
        #expect(FileTypes.kind(forPath: "logo.svg") == .svg)
        #expect(FileTypes.kind(forPath: "clip.mov") == .video)
        #expect(FileTypes.kind(forPath: "song.m4a") == .audio)
        #expect(FileTypes.kind(forPath: "doc.pdf") == .pdf)
        #expect(FileTypes.kind(forPath: "deck.key") == .document)
        #expect(FileTypes.kind(forPath: "x.tar.gz") == .archive)
        #expect(FileTypes.kind(forPath: "mystery") == nil)
        #expect(FileTypes.kind(forPath: "notes.weird") == nil)
    }

    @Test func byMagicBytes() {
        func d(_ b: [UInt8]) -> Data { Data(b) }
        #expect(FileTypes.sniff(d([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0]), path: "noext") == .image)
        #expect(FileTypes.sniff(d([0xFF, 0xD8, 0xFF, 0xE0]), path: "x.bin") == .image)
        #expect(FileTypes.sniff(Data("GIF89a....".utf8), path: "x") == .image)
        #expect(FileTypes.sniff(Data("RIFF\0\0\0\0WEBPVP8 ".utf8), path: "x") == .image)
        #expect(FileTypes.sniff(Data("RIFF\0\0\0\0WAVEfmt ".utf8), path: "x") == .audio)
        #expect(FileTypes.sniff(Data("%PDF-1.7\n".utf8), path: "x") == .pdf)
        #expect(FileTypes.sniff(d([0, 0, 0, 0x18] + Array("ftypheic".utf8) + [0, 0, 0, 0]), path: "x") == .image)
        #expect(FileTypes.sniff(d([0, 0, 0, 0x18] + Array("ftypisom".utf8) + [0, 0, 0, 0]), path: "x") == .video)
        #expect(FileTypes.sniff(d([0, 0, 0, 0x18] + Array("ftypM4A ".utf8) + [0, 0, 0, 0]), path: "x") == .audio)
        #expect(FileTypes.sniff(d([0x1A, 0x45, 0xDF, 0xA3, 1]), path: "x") == .video)
        #expect(FileTypes.sniff(Data("ID3\u{3}".utf8), path: "x") == .audio)
        #expect(FileTypes.sniff(d([0x50, 0x4B, 0x03, 0x04, 0x14]), path: "x") == .archive)
        #expect(FileTypes.sniff(d([0xCF, 0xFA, 0xED, 0xFE, 7, 0, 0, 1]), path: "tool") == .binary)
        // The content wins over a misleading name, but a text name keeps a weak audio guess from winning.
        #expect(FileTypes.sniff(d([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), path: "fake.txt") == .image)
        #expect(FileTypes.sniff(Data("ID3 tags\n".utf8), path: "notes.md") == .text(.markdown))
    }

    @Test func textSniffing() {
        #expect(FileTypes.sniff(Data("#!/usr/bin/env python3\nprint(1)\n".utf8), path: "run") == .text(.python))
        #expect(FileTypes.sniff(Data("#!/bin/bash\necho\n".utf8), path: "run") == .text(.shell))
        #expect(FileTypes.sniff(Data("<?xml version=\"1.0\"?>\n<a/>".utf8), path: "x.conf2") == .text(.xml))
        #expect(FileTypes.sniff(Data("<svg xmlns=\"http://www.w3.org/2000/svg\"/>".utf8), path: "icon") == .svg)
        #expect(FileTypes.sniff(Data("hello, plain\n".utf8), path: "README.weird") == .text(.plain))
        #expect(FileTypes.sniff(Data([0x68, 0x00, 0x69]), path: "x") == .binary)
        // A multi-byte character cut by the sample boundary still reads as text.
        var cut = Data(String(repeating: "é", count: 10).utf8)
        cut.removeLast()
        #expect(FileTypes.looksLikeText(cut))
        #expect(FileTypes.decodeText(Data([0xEF, 0xBB, 0xBF, 0x61])) == "a")
        #expect(FileTypes.decodeText(Data([0xE9])) == "é") // Latin-1 fallback
    }
}

// MARK: - Chunked downloads

/// A Core that serves one file through `fs.readRange` (optionally capped per reply, or absent) and `fs.readBase64`.
private final class FakeFiles: RemoteSession, @unchecked Sendable {
    let environmentId: String
    var bytes: Data
    var ranges: Bool
    var maxReply: Int
    var shrinkAfter: Int?
    private let lock = NSLock()
    private(set) var calls: [String] = []
    private(set) var maxConcurrent = 0
    private var inFlight = 0

    init(env: String = UUID().uuidString, bytes: Data, ranges: Bool = true, maxReply: Int = .max) {
        environmentId = env; self.bytes = bytes; self.ranges = ranges; self.maxReply = maxReply
    }

    func call(_ method: String, _ params: JSON) async throws -> JSON {
        lock.withLock { calls.append(method); inFlight += 1; maxConcurrent = max(maxConcurrent, inFlight) }
        defer { lock.withLock { inFlight -= 1 } }
        try await Task.sleep(for: .milliseconds(Int.random(in: 1...8))) // replies arrive out of order
        switch method {
        case "fs.readRange":
            guard ranges else { throw MelonKitError.server(code: "not_found", message: "no handler for method: fs.readRange") }
            let n = lock.withLock { calls.count }
            if let s = shrinkAfter, n > s { bytes = bytes.prefix(bytes.count / 2) }
            let off = Int(params["offset"]?.number ?? 0), len = Int(params["length"]?.number ?? 0)
            let end = min(bytes.count, off + min(len, maxReply))
            let slice = off < end ? bytes.subdata(in: off..<end) : Data()
            return ["dataBase64": .string(slice.base64EncodedString()), "size": .number(Double(bytes.count))]
        case "fs.readBase64":
            return ["dataBase64": .string(bytes.base64EncodedString())]
        default:
            throw MelonKitError.server(code: "not_found", message: "no handler for method: \(method)")
        }
    }

    func events() -> AsyncStream<RemoteEvent> { AsyncStream { $0.finish() } }
    func terminal(spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> TerminalStream {
        throw MelonKitError.notImplemented("terminal")
    }
}

@Suite struct FileDownloadTests {
    private func tmpDir() -> URL {
        let u = FileManager.default.temporaryDirectory.appending(path: "melon-files-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }

    private func sample(_ n: Int) -> Data { Data((0..<n).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ $0 >> 7) }) }

    @Test func assemblesChunksInOrderWithParallelRequests() async throws {
        let data = sample(1_000_003)
        let core = FakeFiles(bytes: data)
        let dl = FileDownloader(session: core, chunkSize: 64 * 1024, parallel: 4)
        let dest = tmpDir().appending(path: "out.bin")
        let seen = Counter()
        try await dl.download(RemoteFile(spaceId: "s", path: "big.bin", size: Int64(data.count), mtime: 1), to: dest) { seen.set($0) }
        #expect(try Data(contentsOf: dest) == data)
        #expect(seen.value == Int64(data.count))
        #expect(core.maxConcurrent > 1 && core.maxConcurrent <= 4)
        #expect(!core.calls.contains("fs.readBase64"))
        #expect(dl.supportsRanges == true)
    }

    @Test func shortRepliesAreCompleted() async throws {
        let data = sample(300_000)
        let core = FakeFiles(bytes: data, maxReply: 10_000) // the server sends less than asked
        let dest = tmpDir().appending(path: "out.bin")
        try await FileDownloader(session: core, chunkSize: 64 * 1024, parallel: 3)
            .download(RemoteFile(spaceId: "s", path: "f", size: Int64(data.count), mtime: nil), to: dest)
        #expect(try Data(contentsOf: dest) == data)
    }

    @Test func olderCoreFallsBackToWholeFile() async throws {
        let data = sample(50_000)
        let core = FakeFiles(bytes: data, ranges: false)
        let dl = FileDownloader(session: core)
        let dest = tmpDir().appending(path: "x.png")
        try await dl.download(RemoteFile(spaceId: "s", path: "x.png", size: Int64(data.count), mtime: nil), to: dest)
        #expect(try Data(contentsOf: dest) == data)
        #expect(dl.supportsRanges == false)
        #expect(try await dl.head(RemoteFile(spaceId: "s", path: "x.png", size: Int64(data.count), mtime: nil), count: 8) == data.prefix(8))
        // Too big for one message: a clear error instead of a dropped session.
        let big = RemoteFile(spaceId: "s", path: "x.mov", size: FileDownloader.wholeFileLimit + 1, mtime: nil)
        await #expect(throws: FileTransferError.tooLargeForServer(limit: FileDownloader.wholeFileLimit)) {
            try await dl.download(big, to: dest)
        }
    }

    @Test func aFileThatChangesMidDownloadFailsCleanly() async throws {
        let core = FakeFiles(bytes: sample(400_000))
        core.shrinkAfter = 2
        let dir = tmpDir()
        let dest = dir.appending(path: "f.bin")
        await #expect(throws: FileTransferError.changed) {
            try await FileDownloader(session: core, chunkSize: 32 * 1024, parallel: 2)
                .download(RemoteFile(spaceId: "s", path: "f", size: 400_000, mtime: nil), to: dest)
        }
        #expect(!FileManager.default.fileExists(atPath: dest.path))
        #expect((try FileManager.default.contentsOfDirectory(atPath: dir.path)).isEmpty) // no stray .part
    }

    @Test func emptyFilesAndHead() async throws {
        let core = FakeFiles(bytes: Data())
        let dest = tmpDir().appending(path: "empty.txt")
        try await FileDownloader(session: core).download(RemoteFile(spaceId: "s", path: "e", size: 0, mtime: nil), to: dest)
        #expect(try Data(contentsOf: dest).isEmpty)
        let text = FakeFiles(bytes: Data("hello world".utf8))
        #expect(try await FileDownloader(session: text).head(RemoteFile(spaceId: "s", path: "h", size: 11, mtime: nil), count: 5) == Data("hello".utf8))
    }

    @Test func cacheKeysPruneAndEvict() throws {
        let dir = tmpDir()
        let cache = FileCache(directory: dir, maxBytes: 250, maxAge: 3600)
        let f = RemoteFile(spaceId: "s", path: "a/b.png", size: 100, mtime: 5)
        let k1 = FileCache.key(environmentId: "e", file: f)
        #expect(k1 != FileCache.key(environmentId: "e", file: RemoteFile(spaceId: "s", path: "a/b.png", size: 100, mtime: 6)))
        #expect(k1 != FileCache.key(environmentId: "other", file: f))
        let now = Date()
        func put(_ key: String, _ bytes: Int, usedAgo: TimeInterval) throws {
            let u = try cache.prepare(key: key, name: "f.bin")
            try Data(count: bytes).write(to: u)
            try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-usedAgo)], ofItemAtPath: u.deletingLastPathComponent().path)
        }
        try put("old", 10, usedAgo: 7200)   // past maxAge
        try put("a", 100, usedAgo: 300)
        try put("b", 100, usedAgo: 200)
        try put("c", 100, usedAgo: 100)
        #expect(cache.lookup(key: "a", name: "f.bin", now: now) != nil) // touching `a` makes `b` the oldest
        cache.prune(now: now)
        let left = Set(cache.entries().map(\.key))
        #expect(left == ["a", "c"])
        #expect(cache.lookup(key: "zzz", name: "f.bin") == nil)
        #expect(cache.url(key: "k", name: "..").lastPathComponent == "file")
        #expect(cache.url(key: "k", name: "../x").lastPathComponent == ".._x")
    }
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var v: Int64 = 0
    func set(_ n: Int64) { lock.withLock { v = max(v, n) } }
    var value: Int64 { lock.withLock { v } }
}

@Suite struct SyntaxPerformanceTests {
    /// Two megabytes (the editor's limit) lexes in well under a second in a release build; the bound is loose for debug.
    @Test func twoMegabytesOfCode() {
        let line = "export const value = compute(`id-${n}`, { key: \"x\", n: 42 }) /* note */ // tail\n"
        let src = String(repeating: line, count: 2_000_000 / line.utf16.count)
        let start = Date()
        let snap = SyntaxDocument.parse(Array(src.utf16), language: .typescript)
        let elapsed = Date().timeIntervalSince(start)
        print("lexed \(src.utf16.count) UTF-16 units, \(snap.lineStarts.count) lines in \(elapsed)s")
        #expect(snap.lineStarts.count > 20_000)
        #expect(elapsed < 5)
    }
}

// MARK: - Uploads, streaming reads, suggestions

/// A Core that assembles `fs.uploadChunk` pieces (or takes `fs.upload` whole when it has no chunks).
private final class FakeUploads: RemoteSession, @unchecked Sendable {
    let environmentId = UUID().uuidString
    var chunks: Bool
    private let lock = NSLock()
    private(set) var files: [String: Data] = [:]
    private var parts: [String: Data] = [:]
    private(set) var methods: [String] = []

    init(chunks: Bool = true) { self.chunks = chunks }

    func call(_ method: String, _ params: JSON) async throws -> JSON {
        let path = params["path"]?.string ?? ""
        let data = Data(base64Encoded: params["dataBase64"]?.string ?? "") ?? Data()
        return try lock.withLock {
            methods.append(method)
            switch method {
            case "fs.uploadChunk" where chunks:
                let off = Int(params["offset"]?.number ?? -1)
                var part = off == 0 ? Data() : (parts[path] ?? Data())
                guard off == part.count else { throw MelonKitError.server(code: "invalid_params", message: "gap") }
                part.append(data)
                if params["final"] == .bool(true) { files[path] = part; parts[path] = nil } else { parts[path] = part }
                return ["bytes": .number(Double(part.count))]
            case "fs.upload":
                files[path] = data
                return .null
            default:
                throw MelonKitError.server(code: "not_found", message: "no handler for method: \(method)")
            }
        }
    }

    func events() -> AsyncStream<RemoteEvent> { AsyncStream { $0.finish() } }
    func terminal(spaceId: String, sid: String?, cols: Int, rows: Int, resize: Bool) async throws -> TerminalStream {
        throw MelonKitError.notImplemented("terminal")
    }
}

@Suite struct FileUploadTests {
    private func source(_ n: Int) throws -> (URL, Data) {
        let d = Data((0..<n).map { UInt8(truncatingIfNeeded: $0 &* 7) })
        let u = FileManager.default.temporaryDirectory.appending(path: "melon-up-\(UUID().uuidString).bin")
        try d.write(to: u)
        return (u, d)
    }

    @Test func uploadsInPiecesWithProgress() async throws {
        let (src, data) = try source(1_300_001)
        let core = FakeUploads()
        let seen = Counter()
        try await FileUploader(session: core, chunkSize: 256 * 1024).upload(src, spaceId: "s", to: "docs/a.bin") { seen.set($0) }
        #expect(core.files["docs/a.bin"] == data)
        #expect(seen.value == Int64(data.count))
        #expect(core.methods.allSatisfy { $0 == "fs.uploadChunk" })
        #expect(core.methods.count == 5)
    }

    @Test func anEmptyFileIsOnePiece() async throws {
        let (src, _) = try source(0)
        let core = FakeUploads()
        try await FileUploader(session: core).upload(src, spaceId: "s", to: "empty.txt")
        #expect(core.files["empty.txt"] == Data())
    }

    @Test func olderCoresTakeTheWholeFile() async throws {
        let (src, data) = try source(70_000)
        let core = FakeUploads(chunks: false)
        try await FileUploader(session: core, chunkSize: 16 * 1024).upload(src, spaceId: "s", to: "a.bin")
        #expect(core.files["a.bin"] == data)
        #expect(core.methods == ["fs.uploadChunk", "fs.upload"])
    }

    @Test func freeNamesNumberLikeFinder() {
        #expect(FileUploader.freeName("IMG_1.HEIC", in: "", taken: ["README.md"]) == "IMG_1.HEIC")
        #expect(FileUploader.freeName("photo.jpg", in: "docs", taken: ["photo.jpg", "Photo 2.jpg"]) == "docs/photo 3.jpg")
        #expect(FileUploader.freeName("notes", in: ".", taken: ["notes"]) == "notes 2")
    }

    @Test func rangeReadsAPieceForStreaming() async throws {
        let data = Data((0..<100_000).map { UInt8(truncatingIfNeeded: $0) })
        let core = FakeFiles(bytes: data)
        let f = RemoteFile(spaceId: "s", path: "v.mp4", size: Int64(data.count), mtime: 1)
        let piece = try await FileDownloader(session: core).range(f, offset: 99_000, length: 4096)
        #expect(piece == data.subdata(in: 99_000..<100_000))
        let old = FakeFiles(bytes: data, ranges: false)
        await #expect(throws: FileTransferError.self) { try await FileDownloader(session: old).range(f, offset: 0, length: 10) }
    }

    @Test func suggestionsPutTheSameNameFirst() {
        let found = ["src/limit.ts", "web/limit.tsx", "docs/limit.md", "src/limiter.ts", "old/src/limit.ts"]
        #expect(FileSuggestions.sameName(missing: "/home/me/proj/ios/src/limit.ts", found: found)
                == ["src/limit.ts", "old/src/limit.ts", "web/limit.tsx", "docs/limit.md"])
        #expect(FileSuggestions.sameName(missing: "./src/limit.ts", found: found).first == "old/src/limit.ts")
        #expect(FileSuggestions.query(for: "a/b/limit.ts") == "limit")
        #expect(FileSuggestions.query(for: ".env") == ".env")
    }
}
