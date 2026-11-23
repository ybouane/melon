import Foundation

/// What a highlighted span is. The app maps each to a color (desktop editor palette).
public enum SyntaxKind: UInt8, Sendable, CaseIterable, Hashable {
    case keyword, type, string, number, comment, attribute, tag, regexp, variable, heading, emphasis, link
}

/// One highlighted span, in UTF-16 offsets (NSString / TextKit coordinates).
public struct SyntaxToken: Sendable, Hashable {
    public var location: Int
    public var length: Int
    public var kind: SyntaxKind
    public init(location: Int, length: Int, kind: SyntaxKind) { self.location = location; self.length = length; self.kind = kind }
    public var range: NSRange { NSRange(location: location, length: length) }
}

/// What the lexer carries from one line to the next: an open block comment, multi-line string, template literal,
/// fenced code block, markup tag… Equal states at a line start mean everything after it lexes the same, which is
/// what lets an edit re-highlight only up to the line where the old and new states meet again.
public struct LexState: Hashable, Sendable {
    public enum Mode: UInt8, Sendable { case normal, blockComment, string, template, rawString, fence, markupComment, markupTag, blockScalar }
    public var mode: Mode = .normal
    /// Block-comment nesting, raw-string `#` count, or a YAML block scalar's parent indent.
    public var depth: UInt16 = 0
    /// Which multi-line string delimiter is open.
    public var delim: UInt8 = 0
    /// CSS brace depth (declarations vs selectors).
    public var braces: UInt16 = 0
    /// JS/TS: the brace depth inside each open `${ … }` of a template literal (innermost last).
    public var templates: [UInt16] = []
    public init() {}
    public static let initial = LexState()
}

/// A dependency-free, line-at-a-time highlighter: one small state machine per language family (C-like code, markup,
/// CSS, Markdown, YAML, INI/TOML). Not a parser: it colors keywords, types, strings, comments, numbers and attributes
/// well enough to read code on a phone, and it is fast enough to run over megabytes on a background queue.
public struct SyntaxHighlighter: Sendable {
    public let language: SyntaxLanguage
    let family: Family

    enum Family: Sendable { case code(CodeSpec), markup, css(scss: Bool), markdown, yaml, ini(toml: Bool), plain }

    public init(language: SyntaxLanguage) {
        self.language = language
        switch language {
        case .html, .xml: family = .markup
        case .css: family = .css(scss: false)
        case .scss: family = .css(scss: true)
        case .markdown: family = .markdown
        case .yaml: family = .yaml
        case .toml: family = .ini(toml: true)
        case .ini: family = .ini(toml: false)
        case .plain: family = .plain
        default: family = .code(CodeSpec.spec(for: language))
        }
    }

    public var isPlain: Bool { if case .plain = family { true } else { false } }

    /// Lex one line, `buf[start..<end]` (no line terminator), appending tokens offset by `base - 0`: a token at buffer
    /// index `i` gets location `base + i`. Returns the state at the start of the next line.
    public func tokenizeLine(_ buf: UnsafeBufferPointer<UInt16>, start: Int, end: Int, base: Int, state: LexState,
                             into out: inout [SyntaxToken]) -> LexState {
        var lexer = Lexer(buf: buf, end: end, base: base, state: state)
        lexer.i = start
        lexer.lineStart = start
        switch family {
        case .code(let spec): lexer.code(spec)
        case .markup: lexer.markup()
        case .css(let scss): lexer.css(scss: scss)
        case .markdown: lexer.markdown()
        case .yaml: lexer.yaml()
        case .ini(let toml): lexer.ini(toml: toml)
        case .plain: break
        }
        out.append(contentsOf: lexer.out)
        return lexer.state
    }

    /// Every token of `text`, in order (tests and small texts; the editor goes through `SyntaxDocument`).
    public func tokens(in text: String) -> [SyntaxToken] {
        let units = Array(text.utf16)
        var out: [SyntaxToken] = []
        units.withUnsafeBufferPointer { buf in
            var state = LexState.initial
            for (s, e) in SyntaxDocument.lineBounds(buf) {
                state = tokenizeLine(buf, start: s, end: e, base: 0, state: state, into: &out)
            }
        }
        return out
    }
}

// MARK: - Language specs (C-like family)

struct CodeSpec: Sendable {
    struct Delim: Sendable { var text: [UInt16]; var escapes: Bool }
    var lineComments: [[UInt16]] = [u("//")]
    var blockOpen: [UInt16]? = u("/*")
    var blockClose: [UInt16] = u("*/")
    var nested = false
    /// Single-line strings with backslash escapes.
    var quotes: Set<UInt16> = [ch("\""), ch("'")]
    /// Strings that may span lines (`"""`, shell quotes).
    var multiline: [Delim] = []
    var template = false
    var backtickRaw = false
    var rustStrings = false
    var lifetimes = false
    var keywords: Set<String> = []
    var types: Set<String> = []
    var constants: Set<String> = []
    var caseInsensitive = false
    var capitalizedTypes = true
    /// `@word`: Swift/Java/Python decorators (attribute), Objective-C directives (keyword), Ruby ivars (variable).
    var atKind: SyntaxKind?
    var hashDirectives = false
    var rustAttributes = false
    var dollarVariables = false
    var identifierDollar = false
    var regex = false
    var jsonKeys = false
    var hashCommentNeedsBoundary = false
    var lineStartKeywords: Set<String> = []
    var stringPrefixes: Set<String> = []
    var rubySymbols = false

    static func spec(for language: SyntaxLanguage) -> CodeSpec {
        switch language {
        case .swift: swift
        case .javascript: javascript
        case .typescript: typescript
        case .json: json
        case .python: python
        case .go: go
        case .rust: rust
        case .c: c
        case .cpp: cpp
        case .objc: objc
        case .java: java
        case .kotlin: kotlin
        case .ruby: ruby
        case .php: php
        case .shell: shell
        case .sql: sql
        case .dockerfile: dockerfile
        default: CodeSpec()
        }
    }

    static let swift: CodeSpec = {
        var s = CodeSpec()
        s.nested = true
        s.quotes = [ch("\"")]
        s.multiline = [Delim(text: u("\"\"\""), escapes: true)]
        s.atKind = .attribute
        s.hashDirectives = true
        s.keywords = words("""
            associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private
            precedencegroup protocol public rethrows static struct subscript typealias var break case catch continue default defer
            do else fallthrough for guard if in repeat return throw switch where while as Any await async is super self Self throws
            try actor nonisolated isolated some any lazy weak unowned mutating nonmutating override final required convenience
            dynamic optional indirect get set willSet didSet consume borrowing consuming package macro sending
            """)
        s.constants = ["true", "false", "nil"]
        s.types = words("Int Int8 Int16 Int32 Int64 UInt UInt8 UInt16 UInt32 UInt64 Double Float CGFloat Bool String Character Void Never Optional Array Dictionary Set Error")
        return s
    }()

    static let javascript: CodeSpec = {
        var s = CodeSpec()
        s.quotes = [ch("\""), ch("'")]
        s.template = true
        s.regex = true
        s.identifierDollar = true
        s.atKind = .attribute
        s.keywords = words("""
            break case catch class const continue debugger default delete do else export extends finally for function if import in
            instanceof new return super switch this throw try typeof var void while with yield let static async await of get set from as
            """)
        s.constants = ["true", "false", "null", "undefined", "NaN", "Infinity"]
        s.types = words("Array Object String Number Boolean Promise Map Set WeakMap Symbol Date RegExp Error JSON Math BigInt")
        return s
    }()

    static let typescript: CodeSpec = {
        var s = javascript
        s.keywords.formUnion(words("""
            interface type enum implements namespace module declare abstract private protected public readonly keyof infer is
            asserts satisfies override unique accessor
            """))
        s.types.formUnion(words("string number boolean any unknown never void object symbol bigint Record Partial Readonly Pick Omit"))
        return s
    }()

    static let json: CodeSpec = {
        var s = CodeSpec()
        s.quotes = [ch("\"")]
        s.jsonKeys = true
        s.capitalizedTypes = false
        s.constants = ["true", "false", "null"]
        return s
    }()

    static let python: CodeSpec = {
        var s = CodeSpec()
        s.lineComments = [u("#")]
        s.blockOpen = nil
        s.multiline = [Delim(text: u("\"\"\""), escapes: true), Delim(text: u("'''"), escapes: true)]
        s.atKind = .attribute
        s.stringPrefixes = ["f", "r", "b", "u", "rb", "br", "fr", "rf"]
        s.keywords = words("""
            and as assert async await break class continue def del elif else except finally for from global if import in is lambda
            nonlocal not or pass raise return try while with yield match case self cls print
            """)
        s.constants = ["True", "False", "None"]
        s.types = words("int float str bool list dict set tuple bytes object type range Exception")
        return s
    }()

    static let go: CodeSpec = {
        var s = CodeSpec()
        s.backtickRaw = true
        s.capitalizedTypes = false
        s.keywords = words("""
            break case chan const continue default defer else fallthrough for func go goto if import interface map package range
            return select struct switch type var
            """)
        s.constants = ["true", "false", "nil", "iota"]
        s.types = words("""
            bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32
            uint64 uintptr any comparable
            """)
        return s
    }()

    static let rust: CodeSpec = {
        var s = CodeSpec()
        s.nested = true
        s.quotes = [ch("\""), ch("'")]
        s.lifetimes = true
        s.rustStrings = true
        s.rustAttributes = true
        s.hashDirectives = true
        s.stringPrefixes = ["b"]
        s.keywords = words("""
            as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref
            return self Self static struct super trait type unsafe use where while macro_rules union
            """)
        s.constants = ["true", "false", "None", "Some", "Ok", "Err"]
        s.types = words("i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String Vec Option Result Box")
        return s
    }()

    static let c: CodeSpec = {
        var s = CodeSpec()
        s.hashDirectives = true
        s.capitalizedTypes = false
        s.keywords = words("""
            auto break case const continue default do else enum extern for goto if inline register restrict return sizeof static
            struct switch typedef union volatile while _Bool _Atomic _Noreturn
            """)
        s.constants = ["true", "false", "NULL"]
        s.types = words("""
            char short int long float double signed unsigned void bool size_t ssize_t int8_t int16_t int32_t int64_t uint8_t uint16_t
            uint32_t uint64_t uintptr_t FILE
            """)
        return s
    }()

    static let cpp: CodeSpec = {
        var s = c
        s.capitalizedTypes = true
        s.keywords.formUnion(words("""
            alignas alignof and asm catch class constexpr consteval constinit const_cast decltype delete dynamic_cast explicit export
            friend mutable namespace new noexcept not operator or private protected public reinterpret_cast static_assert static_cast
            template this thread_local throw try typeid typename using virtual override final co_await co_return co_yield concept
            requires
            """))
        s.constants.formUnion(["nullptr"])
        s.types.formUnion(words("std string vector map set unique_ptr shared_ptr auto wchar_t char8_t char16_t char32_t"))
        return s
    }()

    static let objc: CodeSpec = {
        var s = c
        s.capitalizedTypes = true
        s.atKind = .keyword
        s.keywords.formUnion(words("self super id instancetype nonatomic atomic strong weak copy assign readonly readwrite nullable nonnull in out inout"))
        s.constants.formUnion(["YES", "NO", "nil", "Nil"])
        s.types.formUnion(words("BOOL SEL Class IMP NSInteger NSUInteger CGFloat"))
        return s
    }()

    static let java: CodeSpec = {
        var s = CodeSpec()
        s.atKind = .attribute
        s.multiline = [Delim(text: u("\"\"\""), escapes: true)]
        s.keywords = words("""
            abstract assert break case catch class const continue default do else enum extends final finally for goto if implements
            import instanceof interface native new package private protected public return static strictfp super switch synchronized
            this throw throws transient try volatile while var record sealed permits yield non-sealed
            """)
        s.constants = ["true", "false", "null"]
        s.types = words("boolean byte char short int long float double void")
        return s
    }()

    static let kotlin: CodeSpec = {
        var s = CodeSpec()
        s.nested = true
        s.atKind = .attribute
        s.identifierDollar = false
        s.multiline = [Delim(text: u("\"\"\""), escapes: false)]
        s.keywords = words("""
            as break class continue do else for fun if in interface is object package return super this throw try typealias typeof
            val var when while by catch constructor delegate dynamic field file finally get import init param property receiver set
            setparam where actual abstract annotation companion const crossinline data enum expect external final infix inline inner
            internal lateinit noinline open operator out override private protected public reified sealed suspend tailrec vararg
            """)
        s.constants = ["true", "false", "null"]
        return s
    }()

    static let ruby: CodeSpec = {
        var s = CodeSpec()
        s.lineComments = [u("#")]
        s.blockOpen = nil
        s.atKind = .variable
        s.rubySymbols = true
        s.dollarVariables = true
        s.keywords = words("""
            alias and begin break case class def defined? do else elsif end ensure for if in module next not or redo rescue retry
            return self super then undef unless until when while yield require require_relative attr_accessor attr_reader
            attr_writer private protected public include extend lambda proc puts
            """)
        s.constants = ["true", "false", "nil"]
        return s
    }()

    static let php: CodeSpec = {
        var s = CodeSpec()
        s.lineComments = [u("//"), u("#")]
        s.dollarVariables = true
        s.keywords = words("""
            abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty
            enddeclare endfor endforeach endif endswitch endwhile enum extends final finally fn for foreach function global goto if
            implements include include_once instanceof insteadof interface isset list match namespace new or print private protected
            public readonly require require_once return static switch throw trait try unset use var while xor yield php
            """)
        s.caseInsensitive = true
        s.constants = ["true", "false", "null"]
        s.types = words("int float string bool void mixed never object iterable self parent")
        return s
    }()

    static let shell: CodeSpec = {
        var s = CodeSpec()
        s.lineComments = [u("#")]
        s.hashCommentNeedsBoundary = true
        s.blockOpen = nil
        s.quotes = []
        s.multiline = [Delim(text: u("\""), escapes: true), Delim(text: u("'"), escapes: false)]
        s.dollarVariables = true
        s.capitalizedTypes = false
        s.keywords = words("""
            if then else elif fi for while until do done case esac in function return local export source alias unset readonly
            declare typeset set shift exit break continue select time eval exec trap let echo printf cd test true false
            """)
        return s
    }()

    static let sql: CodeSpec = {
        var s = CodeSpec()
        s.lineComments = [u("--")]
        s.quotes = [ch("'"), ch("\""), ch("`")]
        s.caseInsensitive = true
        s.capitalizedTypes = false
        s.keywords = words("""
            select from where and or not insert into values update set delete create table drop alter add column index primary key
            foreign references unique join left right inner outer full cross on as group by order having limit offset union all
            distinct case when then else end exists in is like between with returning view trigger begin commit rollback
            transaction if default constraint check cascade asc desc database schema grant revoke replace explain analyze
            """)
        s.constants = ["null", "true", "false"]
        s.types = words("int integer bigint smallint tinyint serial real float double decimal numeric varchar char text blob boolean bool date time timestamp timestamptz json jsonb uuid")
        return s
    }()

    static let dockerfile: CodeSpec = {
        var s = shell
        s.lineStartKeywords = words("FROM RUN CMD LABEL MAINTAINER EXPOSE ENV ADD COPY ENTRYPOINT VOLUME USER WORKDIR ARG ONBUILD STOPSIGNAL HEALTHCHECK SHELL")
        s.keywords.formUnion(["AS", "as"])
        return s
    }()
}

private func u(_ s: String) -> [UInt16] { Array(s.utf16) }
private func ch(_ s: Unicode.Scalar) -> UInt16 { UInt16(s.value) }
private func words(_ s: String) -> Set<String> { Set(s.split(whereSeparator: { $0 == " " || $0 == "\n" }).map(String.init)) }

// MARK: - The lexer

private enum A {
    static let tab: UInt16 = 9, space: UInt16 = 32, bang: UInt16 = 33, dq: UInt16 = 34, hash: UInt16 = 35, dollar: UInt16 = 36
    static let percent: UInt16 = 37, amp: UInt16 = 38, sq: UInt16 = 39, lparen: UInt16 = 40, rparen: UInt16 = 41, star: UInt16 = 42
    static let plus: UInt16 = 43, comma: UInt16 = 44, minus: UInt16 = 45, dot: UInt16 = 46, slash: UInt16 = 47, zero: UInt16 = 48
    static let nine: UInt16 = 57, colon: UInt16 = 58, semicolon: UInt16 = 59, lt: UInt16 = 60, eq: UInt16 = 61, gt: UInt16 = 62
    static let question: UInt16 = 63, at: UInt16 = 64, lbracket: UInt16 = 91, backslash: UInt16 = 92, rbracket: UInt16 = 93
    static let underscore: UInt16 = 95, backtick: UInt16 = 96, lbrace: UInt16 = 123, pipe: UInt16 = 124, rbrace: UInt16 = 125
    static let tilde: UInt16 = 126
}

@inline(__always) private func isDigit(_ c: UInt16) -> Bool { c >= A.zero && c <= A.nine }
@inline(__always) private func isAlpha(_ c: UInt16) -> Bool { (c >= 65 && c <= 90) || (c >= 97 && c <= 122) }
@inline(__always) private func isUpper(_ c: UInt16) -> Bool { c >= 65 && c <= 90 }
@inline(__always) private func isHex(_ c: UInt16) -> Bool { isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102) }
@inline(__always) private func isSpace(_ c: UInt16) -> Bool { c == A.space || c == A.tab || c == 13 || c == 12 }

private struct Lexer {
    let buf: UnsafeBufferPointer<UInt16>
    let end: Int
    let base: Int
    var state: LexState
    var i = 0
    var lineStart = 0
    var out: [SyntaxToken] = []
    /// Where a token that opened before a mode switch began (so `/* …` is one comment token, not two).
    var carry: Int?

    init(buf: UnsafeBufferPointer<UInt16>, end: Int, base: Int, state: LexState) {
        self.buf = buf; self.end = end; self.base = base; self.state = state
    }

    @inline(__always) mutating func emit(_ s: Int, _ e: Int, _ k: SyntaxKind) {
        let e = min(e, end)
        guard e > s else { return }
        if let last = out.last, last.kind == k, last.location + last.length == base + s {
            out[out.count - 1].length += e - s
        } else {
            out.append(SyntaxToken(location: base + s, length: e - s, kind: k))
        }
    }

    @inline(__always) func at(_ j: Int) -> UInt16 { j < end ? buf[j] : 0 }

    @inline(__always) func matches(_ p: [UInt16], _ j: Int) -> Bool {
        guard j + p.count <= end else { return false }
        for k in 0..<p.count where buf[j + k] != p[k] { return false }
        return true
    }

    mutating func takeStart() -> Int { defer { carry = nil }; return carry ?? i }

    func isIdentStart(_ c: UInt16, dollar: Bool = false) -> Bool { isAlpha(c) || c == A.underscore || c >= 0x80 || (dollar && c == A.dollar) }
    func isIdentChar(_ c: UInt16, dollar: Bool = false) -> Bool { isIdentStart(c, dollar: dollar) || isDigit(c) }

    func word(_ s: Int, _ e: Int, lower: Bool = false) -> String? {
        guard e - s <= 24 else { return nil }
        let w = String(decoding: UnsafeBufferPointer(rebasing: buf[s..<e]), as: UTF16.self)
        return lower ? w.lowercased() : w
    }

    /// Past a quoted string that started just before `j` (the opening quote is at `j - 1`). Stops at the line's end.
    func scanQuoted(_ j: Int, quote: UInt16, escapes: Bool) -> Int {
        var j = j
        while j < end {
            let c = buf[j]
            if escapes && c == A.backslash { j += 2; continue }
            if c == quote { return j + 1 }
            j += 1
        }
        return end
    }

    func scanNumber(_ j: Int) -> Int {
        var j = j
        if buf[j] == A.zero, let n = Optional(at(j + 1)), n == 120 || n == 88 || n == 98 || n == 66 || n == 111 || n == 79 {
            j += 2
            while j < end, isHex(buf[j]) || buf[j] == A.underscore { j += 1 }
        } else {
            while j < end {
                let d = buf[j]
                if isDigit(d) || d == A.underscore { j += 1 }
                else if d == A.dot, isDigit(at(j + 1)) { j += 1 }
                else if d == 101 || d == 69, isDigit(at(j + 1)) || ((at(j + 1) == A.plus || at(j + 1) == A.minus) && isDigit(at(j + 2))) { j += 2 }
                else { break }
            }
        }
        while j < end, isAlpha(buf[j]) || isDigit(buf[j]) || buf[j] == A.underscore { j += 1 } // suffixes: u, L, f, i32, n, px
        return j
    }

    // MARK: C-like code

    mutating func code(_ spec: CodeSpec) {
        var regexOK = true
        var firstWord = true
        outer: while i < end {
            switch state.mode {
            case .blockComment:
                let s = takeStart()
                guard let open = spec.blockOpen else { state.mode = .normal; continue }
                var closed = false
                while i < end {
                    if spec.nested, matches(open, i) { state.depth += 1; i += open.count; continue }
                    if matches(spec.blockClose, i) {
                        i += spec.blockClose.count
                        if state.depth == 0 { closed = true; break }
                        state.depth -= 1
                        continue
                    }
                    i += 1
                }
                emit(s, i, .comment)
                if closed { state.mode = .normal; state.depth = 0 }
                continue
            case .string:
                guard !spec.multiline.isEmpty else { state.mode = .normal; continue }
                let s = takeStart()
                let d = spec.multiline[min(Int(state.delim), spec.multiline.count - 1)]
                var closed = false
                while i < end {
                    if d.escapes && buf[i] == A.backslash { i += 2; continue }
                    if matches(d.text, i) { i += d.text.count; closed = true; break }
                    if spec.dollarVariables, buf[i] == A.dollar, d.escapes, isIdentStart(at(i + 1)) || at(i + 1) == A.lbrace {
                        // "$HOME" inside a shell string: the variable shows through.
                        emit(s, i, .string)
                        let ve = scanDollar(i)
                        emit(i, ve, .variable)
                        i = ve
                        carry = i
                        continue outer
                    }
                    i += 1
                }
                i = min(i, end)
                emit(s, i, .string)
                if closed { state.mode = .normal; regexOK = false }
                continue
            case .template:
                let s = takeStart()
                while i < end {
                    let c = buf[i]
                    if c == A.backslash { i += 2; continue }
                    if c == A.backtick { i += 1; state.mode = .normal; regexOK = false; break }
                    if c == A.dollar, at(i + 1) == A.lbrace {
                        i += 2
                        state.templates.append(0)
                        state.mode = .normal
                        regexOK = true
                        break
                    }
                    i += 1
                }
                i = min(i, end)
                emit(s, i, .string)
                continue
            case .rawString:
                let s = takeStart()
                var closed = false
                if spec.backtickRaw {
                    while i < end { if buf[i] == A.backtick { i += 1; closed = true; break }; i += 1 }
                } else {
                    let hashes = Int(state.depth)
                    while i < end {
                        if buf[i] == A.dq {
                            var h = 0
                            while h < hashes, at(i + 1 + h) == A.hash { h += 1 }
                            if h == hashes { i += 1 + h; closed = true; break }
                        }
                        i += 1
                    }
                }
                emit(s, i, .string)
                if closed { state.mode = .normal; state.depth = 0 }
                continue
            default:
                break
            }

            let c = buf[i]
            if isSpace(c) { i += 1; continue }

            for lc in spec.lineComments where matches(lc, i) {
                if spec.hashCommentNeedsBoundary, i > lineStart, !isSpace(buf[i - 1]), buf[i - 1] != A.semicolon { break }
                emit(i, end, .comment)
                i = end
                continue outer
            }
            if let open = spec.blockOpen, matches(open, i) {
                carry = i
                i += open.count
                state.mode = .blockComment
                state.depth = 0
                continue
            }
            if !state.templates.isEmpty {
                let top = state.templates.count - 1
                if c == A.lbrace { state.templates[top] += 1 }
                else if c == A.rbrace {
                    if state.templates[top] == 0 {
                        state.templates.removeLast()
                        state.mode = .template
                        carry = i
                        i += 1
                        continue
                    }
                    state.templates[top] -= 1
                }
            }
            if spec.template, c == A.backtick {
                state.mode = .template
                carry = i
                i += 1
                continue
            }
            if spec.backtickRaw, c == A.backtick {
                state.mode = .rawString
                carry = i
                i += 1
                continue
            }
            if let idx = spec.multiline.firstIndex(where: { matches($0.text, i) }) {
                state.mode = .string
                state.delim = UInt8(idx)
                carry = i
                i += spec.multiline[idx].text.count
                continue
            }
            if spec.lifetimes, c == A.sq, isIdentStart(at(i + 1)), at(i + 2) != A.sq {
                var j = i + 1
                while j < end, isIdentChar(buf[j]) { j += 1 }
                emit(i, j, .attribute)
                i = j
                continue
            }
            if spec.quotes.contains(c) {
                let s = i
                i = scanQuoted(i + 1, quote: c, escapes: true)
                emit(s, i, spec.jsonKeys && isKeyColon(i) ? .attribute : .string)
                regexOK = false
                firstWord = false
                continue
            }
            if isDigit(c) || (c == A.dot && isDigit(at(i + 1)) && !(i > lineStart && isIdentChar(buf[i - 1]))) {
                let s = i
                i = scanNumber(i)
                emit(s, i, .number)
                regexOK = false
                firstWord = false
                continue
            }
            if isIdentStart(c, dollar: spec.identifierDollar) {
                let s = i
                while i < end, isIdentChar(buf[i], dollar: spec.identifierDollar) { i += 1 }
                if spec.rubySymbols, at(i) == A.question || at(i) == A.bang { i += 1 }
                let raw = word(s, i)
                // String prefixes: f"…", r'…', b"…", r#"…"#.
                if let w = raw?.lowercased(), i < end {
                    if spec.rustStrings, w == "r" || w == "br", buf[i] == A.dq || buf[i] == A.hash {
                        var h = 0
                        while at(i + h) == A.hash { h += 1 }
                        if at(i + h) == A.dq {
                            state.mode = .rawString
                            state.depth = UInt16(h)
                            carry = s
                            i += h + 1
                            continue
                        }
                    }
                    if spec.stringPrefixes.contains(w), spec.quotes.contains(buf[i]) || spec.multiline.contains(where: { matches($0.text, i) }) {
                        if let idx = spec.multiline.firstIndex(where: { matches($0.text, i) }) {
                            state.mode = .string
                            state.delim = UInt8(idx)
                            carry = s
                            i += spec.multiline[idx].text.count
                            continue
                        }
                        i = scanQuoted(i + 1, quote: buf[i], escapes: true)
                        emit(s, i, .string)
                        regexOK = false
                        continue
                    }
                }
                var kind: SyntaxKind?
                if let raw {
                    let key = spec.caseInsensitive ? raw.lowercased() : raw
                    if firstWord, !spec.lineStartKeywords.isEmpty, spec.lineStartKeywords.contains(raw.uppercased()) { kind = .keyword }
                    else if spec.keywords.contains(key) || spec.constants.contains(key) { kind = .keyword }
                    else if spec.types.contains(key) { kind = .type }
                }
                if kind == nil, spec.capitalizedTypes, isUpper(c) { kind = .type }
                if spec.jsonKeys { kind = raw.map { spec.constants.contains($0) } == true ? .keyword : nil }
                if let kind { emit(s, i, kind) }
                regexOK = kind == .keyword && !(raw.map { spec.constants.contains($0) } ?? false)
                firstWord = false
                continue
            }
            if c == A.at, let k = spec.atKind {
                if at(i + 1) == A.dq {
                    let s = i
                    i = scanQuoted(i + 2, quote: A.dq, escapes: true)
                    emit(s, i, .string)
                    continue
                }
                if isIdentStart(at(i + 1)) || (k == .variable && at(i + 1) == A.at) {
                    let s = i
                    i += 1
                    if at(i) == A.at { i += 1 }
                    while i < end, isIdentChar(buf[i]) { i += 1 }
                    emit(s, i, k)
                    regexOK = false
                    continue
                }
            }
            if spec.hashDirectives, c == A.hash {
                if spec.rustAttributes, at(i + 1) == A.lbracket || (at(i + 1) == A.bang && at(i + 2) == A.lbracket) {
                    let s = i
                    var depth = 0
                    while i < end {
                        if buf[i] == A.lbracket { depth += 1 }
                        else if buf[i] == A.rbracket { depth -= 1; if depth == 0 { i += 1; break } }
                        i += 1
                    }
                    emit(s, i, .attribute)
                    continue
                }
                if isIdentStart(at(i + 1)) {
                    let s = i
                    i += 1
                    while i < end, isIdentChar(buf[i]) { i += 1 }
                    let directive = word(s + 1, i)
                    emit(s, i, .attribute)
                    if directive == "include" || directive == "import" {
                        var j = i
                        while j < end, isSpace(buf[j]) { j += 1 }
                        if at(j) == A.lt {
                            let e = scanQuoted(j + 1, quote: A.gt, escapes: false)
                            emit(j, e, .string)
                            i = e
                        }
                    }
                    continue
                }
            }
            if spec.dollarVariables, c == A.dollar, i + 1 < end {
                let e = scanDollar(i)
                if e > i + 1 { emit(i, e, .variable); i = e; regexOK = false; continue }
            }
            if spec.rubySymbols, c == A.colon, isIdentStart(at(i + 1)), !(i > lineStart && (buf[i - 1] == A.colon || isIdentChar(buf[i - 1]))) {
                let s = i
                i += 1
                while i < end, isIdentChar(buf[i]) { i += 1 }
                if at(i) == A.question || at(i) == A.bang { i += 1 }
                emit(s, i, .attribute)
                continue
            }
            if spec.regex, c == A.slash, regexOK, let e = scanRegex(i + 1) {
                emit(i, e, .regexp)
                i = e
                regexOK = false
                continue
            }
            regexOK = !(c == A.rparen || c == A.rbracket || c == A.rbrace)
            if !(c == A.pipe || c == A.amp || c == A.semicolon) { firstWord = false } else { firstWord = true }
            i += 1
        }
        // Single-line constructs never carry over; multi-line ones keep their mode.
    }

    func isKeyColon(_ j: Int) -> Bool {
        var j = j
        while j < end, isSpace(buf[j]) { j += 1 }
        return at(j) == A.colon
    }

    /// `$name`, `${…}`, `$1`, `$@`, `$(`: the end of a variable reference starting at `j` (`buf[j] == "$"`).
    func scanDollar(_ j: Int) -> Int {
        let n = at(j + 1)
        if n == A.lbrace { return scanQuoted(j + 2, quote: A.rbrace, escapes: false) }
        if n == A.lparen { return j + 2 }
        if isIdentStart(n) {
            var e = j + 1
            while e < end, isIdentChar(buf[e]) { e += 1 }
            return e
        }
        if isDigit(n) || n == A.at || n == A.hash || n == A.question || n == A.bang || n == A.star || n == A.dollar || n == A.minus {
            return j + 2
        }
        return j + 1
    }

    /// The end of a `/regex/flags` literal whose body starts at `j`, or nil when the line has no closing slash.
    func scanRegex(_ j: Int) -> Int? {
        var j = j
        var inClass = false
        if at(j) == A.space { return nil }
        while j < end {
            let c = buf[j]
            if c == A.backslash { j += 2; continue }
            if c == A.lbracket { inClass = true }
            else if c == A.rbracket { inClass = false }
            else if c == A.slash, !inClass {
                j += 1
                while j < end, isAlpha(buf[j]) { j += 1 }
                return j
            }
            j += 1
        }
        return nil
    }

    // MARK: HTML / XML

    mutating func markup() {
        let commentOpen = u("<!--"), commentClose = u("-->"), cdataOpen = u("<![CDATA["), cdataClose = u("]]>")
        while i < end {
            switch state.mode {
            case .markupComment:
                let s = takeStart()
                var closed = false
                while i < end { if matches(commentClose, i) { i += 3; closed = true; break }; i += 1 }
                emit(s, i, .comment)
                if closed { state.mode = .normal }
                continue
            case .string:
                let s = takeStart()
                var closed = false
                while i < end { if matches(cdataClose, i) { i += 3; closed = true; break }; i += 1 }
                emit(s, i, .string)
                if closed { state.mode = .normal }
                continue
            case .markupTag:
                let c = buf[i]
                if isSpace(c) || c == A.eq { i += 1; continue }
                if c == A.gt { emit(i, i + 1, .tag); i += 1; state.mode = .normal; continue }
                if (c == A.slash || c == A.question), at(i + 1) == A.gt { emit(i, i + 2, .tag); i += 2; state.mode = .normal; continue }
                if c == A.dq || c == A.sq {
                    let s = i
                    i = scanQuoted(i + 1, quote: c, escapes: false)
                    emit(s, i, .string)
                    continue
                }
                let s = i
                while i < end, !isSpace(buf[i]), buf[i] != A.eq, buf[i] != A.gt, !(buf[i] == A.slash && at(i + 1) == A.gt) { i += 1 }
                if i == s { i += 1; continue }
                emit(s, i, s > lineStart && buf[s - 1] == A.eq ? .string : .attribute)
                continue
            default:
                break
            }
            let c = buf[i]
            if c == A.lt {
                if matches(commentOpen, i) { carry = i; i += 4; state.mode = .markupComment; continue }
                if matches(cdataOpen, i) { carry = i; i += 9; state.mode = .string; continue }
                let n = at(i + 1)
                if isAlpha(n) || n == A.slash || n == A.bang || n == A.question {
                    let s = i
                    i += (n == A.slash || n == A.bang || n == A.question) ? 2 : 1
                    while i < end, isIdentChar(buf[i]) || buf[i] == A.colon || buf[i] == A.minus || buf[i] == A.dot { i += 1 }
                    emit(s, i, .tag)
                    state.mode = .markupTag
                    continue
                }
            }
            if c == A.amp {
                var j = i + 1
                while j < end, j - i < 12, isIdentChar(buf[j]) || buf[j] == A.hash { j += 1 }
                if at(j) == A.semicolon, j > i + 1 { emit(i, j + 1, .keyword); i = j + 1; continue }
            }
            i += 1
        }
    }

    // MARK: CSS / SCSS

    mutating func css(scss: Bool) {
        var inValue = false
        while i < end {
            if state.mode == .blockComment {
                let s = takeStart()
                var closed = false
                while i < end { if buf[i] == A.star, at(i + 1) == A.slash { i += 2; closed = true; break }; i += 1 }
                emit(s, i, .comment)
                if closed { state.mode = .normal }
                continue
            }
            if state.mode != .normal { state.mode = .normal }
            let c = buf[i]
            if isSpace(c) { i += 1; continue }
            if c == A.slash, at(i + 1) == A.star { carry = i; i += 2; state.mode = .blockComment; continue }
            if scss, c == A.slash, at(i + 1) == A.slash { emit(i, end, .comment); i = end; continue }
            if c == A.dq || c == A.sq {
                let s = i
                i = scanQuoted(i + 1, quote: c, escapes: true)
                emit(s, i, .string)
                continue
            }
            if c == A.lbrace { state.braces &+= 1; inValue = false; i += 1; continue }
            if c == A.rbrace { if state.braces > 0 { state.braces -= 1 }; inValue = false; i += 1; continue }
            if c == A.semicolon { inValue = false; i += 1; continue }
            if c == A.at, isIdentStart(at(i + 1)) {
                let s = i
                i += 1
                while i < end, isIdentChar(buf[i]) || buf[i] == A.minus { i += 1 }
                emit(s, i, .keyword)
                continue
            }
            if (scss && c == A.dollar) || (c == A.minus && at(i + 1) == A.minus && isIdentStart(at(i + 2))) {
                let s = i
                i += 1
                while i < end, isIdentChar(buf[i]) || buf[i] == A.minus { i += 1 }
                if i > s + 1 {
                    let isDecl = !inValue && isKeyColon(i)
                    emit(s, i, .variable)
                    if isDecl { inValue = true }
                    continue
                }
            }
            if c == A.bang, isAlpha(at(i + 1)) {
                let s = i
                i += 1
                while i < end, isAlpha(buf[i]) { i += 1 }
                emit(s, i, .keyword)
                continue
            }
            if c == A.hash {
                let s = i
                i += 1
                while i < end, isIdentChar(buf[i]) || buf[i] == A.minus { i += 1 }
                emit(s, i, inValue ? .number : .type)
                continue
            }
            if isDigit(c) || (c == A.dot && isDigit(at(i + 1))) || (c == A.minus && (isDigit(at(i + 1)) || at(i + 1) == A.dot) && inValue) {
                let s = i
                if c == A.minus { i += 1 }
                i = scanNumber(i)
                if at(i) == A.percent { i += 1 }
                emit(s, i, .number)
                continue
            }
            if c == A.dot, isIdentStart(at(i + 1)), !inValue {
                let s = i
                i += 1
                while i < end, isIdentChar(buf[i]) || buf[i] == A.minus { i += 1 }
                emit(s, i, .type)
                continue
            }
            if c == A.colon, !inValue {
                // Pseudo-class (`a:hover`, `::before`) or the colon of a declaration.
                var j = i + 1
                if at(j) == A.colon { j += 1 }
                if isIdentStart(at(j)) {
                    var e = j
                    while e < end, isIdentChar(buf[e]) || buf[e] == A.minus { e += 1 }
                    emit(i, e, .keyword)
                    i = e
                    continue
                }
                inValue = state.braces > 0
                i += 1
                continue
            }
            if isIdentStart(c) || c == A.minus || c == A.star || c == A.amp {
                let s = i
                i += 1
                while i < end, isIdentChar(buf[i]) || buf[i] == A.minus { i += 1 }
                if inValue {
                    if at(i) == A.lparen { /* a function: url(), rgb() — plain */ }
                    continue
                }
                if state.braces > 0, isKeyColon(i), !lineHasBrace(from: i) {
                    emit(s, i, .attribute)
                    var j = i
                    while at(j) != A.colon { j += 1 }
                    i = j + 1
                    inValue = true
                    continue
                }
                if isIdentStart(c) { emit(s, i, .tag) }
                continue
            }
            i += 1
        }
    }

    func lineHasBrace(from j: Int) -> Bool {
        var j = j
        while j < end { if buf[j] == A.lbrace { return true }; if buf[j] == A.semicolon { return false }; j += 1 }
        return false
    }

    // MARK: Markdown

    mutating func markdown() {
        var j = i
        while j < end, buf[j] == A.space { j += 1 }
        let fence = (at(j) == A.backtick && at(j + 1) == A.backtick && at(j + 2) == A.backtick)
            || (at(j) == A.tilde && at(j + 1) == A.tilde && at(j + 2) == A.tilde)
        if state.mode == .fence {
            if fence, j - i < 4 { emit(i, end, .tag); state.mode = .normal } else { emit(i, end, .string) }
            i = end
            return
        }
        if fence, j - i < 4 { emit(i, end, .tag); state.mode = .fence; i = end; return }
        if at(j) == A.lt, matches(u("<!--"), j) {
            emit(j, end, .comment)
            if !containsSequence(u("-->"), from: j + 4) { state.mode = .markupComment }
            i = end
            return
        }
        if state.mode == .markupComment {
            emit(i, end, .comment)
            if containsSequence(u("-->"), from: i) { state.mode = .normal }
            i = end
            return
        }
        if at(j) == A.hash {
            var h = j
            while h < end, buf[h] == A.hash { h += 1 }
            if h - j <= 6, h == end || isSpace(buf[h]) { emit(j, end, .heading); i = end; return }
        }
        if at(j) == A.gt { emit(j, end, .comment); i = end; return }
        // Thematic break: --- *** ___
        if at(j) == A.minus || at(j) == A.star || at(j) == A.underscore {
            let m = buf[j]
            var k = j, n = 0
            while k < end, buf[k] == m || buf[k] == A.space { if buf[k] == m { n += 1 }; k += 1 }
            if k == end, n >= 3 { emit(j, end, .keyword); i = end; return }
        }
        // List markers.
        if (at(j) == A.minus || at(j) == A.star || at(j) == A.plus), at(j + 1) == A.space {
            emit(j, j + 1, .keyword)
            j += 2
            if at(j) == A.lbracket, at(j + 2) == A.rbracket { emit(j, j + 3, .keyword); j += 3 }
        } else if isDigit(at(j)) {
            var k = j
            while k < end, isDigit(buf[k]) { k += 1 }
            if at(k) == A.dot || at(k) == A.rparen, at(k + 1) == A.space { emit(j, k + 1, .keyword); j = k + 2 }
        }
        i = j
        while i < end {
            let c = buf[i]
            if c == A.backtick {
                var n = 0
                while at(i + n) == A.backtick { n += 1 }
                var k = i + n
                var found = -1
                while k < end {
                    if buf[k] == A.backtick {
                        var m = 0
                        while at(k + m) == A.backtick { m += 1 }
                        if m == n { found = k + m; break }
                        k += m
                        continue
                    }
                    k += 1
                }
                if found > 0 { emit(i, found, .string); i = found } else { i += n }
                continue
            }
            if c == A.star || c == A.underscore {
                let double = at(i + 1) == c
                let n = double ? 2 : 1
                let open = i + n
                let boundary = c == A.star || i == lineStart || !isIdentChar(buf[i - 1])
                if boundary, open < end, !isSpace(buf[open]), let close = findRun(c, count: n, from: open + 1) {
                    emit(i, close + n, .emphasis)
                    i = close + n
                    continue
                }
                i += n
                continue
            }
            if c == A.lbracket || (c == A.bang && at(i + 1) == A.lbracket) {
                let s = i
                let open = c == A.bang ? i + 1 : i
                if let close = findChar(A.rbracket, from: open + 1) {
                    emit(s, close + 1, .link)
                    i = close + 1
                    if at(i) == A.lparen, let paren = findChar(A.rparen, from: i + 1) {
                        emit(i, paren + 1, .string)
                        i = paren + 1
                    }
                    continue
                }
            }
            if c == A.lt, isAlpha(at(i + 1)), let close = findChar(A.gt, from: i + 1) {
                emit(i, close + 1, .tag)
                i = close + 1
                continue
            }
            i += 1
        }
    }

    func findChar(_ c: UInt16, from j: Int) -> Int? {
        var j = j
        while j < end { if buf[j] == c { return j }; j += 1 }
        return nil
    }

    func findRun(_ c: UInt16, count: Int, from j: Int) -> Int? {
        var j = j
        while j + count <= end {
            if buf[j] == c, count == 1 || at(j + 1) == c, !isSpace(buf[j - 1]) {
                if count == 1, at(j + 1) == c { j += 2; continue }
                return j
            }
            j += 1
        }
        return nil
    }

    func containsSequence(_ p: [UInt16], from j: Int) -> Bool {
        var j = j
        while j + p.count <= end { if matches(p, j) { return true }; j += 1 }
        return false
    }

    // MARK: YAML

    mutating func yaml() {
        var j = i
        while j < end, buf[j] == A.space { j += 1 }
        let indent = UInt16(j - i)
        if state.mode == .blockScalar {
            if j == end || indent > state.depth { emit(i, end, .string); i = end; return }
            state.mode = .normal
        }
        if at(j) == A.hash { emit(j, end, .comment); i = end; return }
        if j == i, (matches(u("---"), i) || matches(u("..."), i)), i + 3 == end || isSpace(at(i + 3)) {
            emit(i, i + 3, .keyword)
            i += 3
        } else {
            i = j
        }
        while at(i) == A.minus, at(i + 1) == A.space || i + 1 == end {
            emit(i, i + 1, .keyword)
            i += 1
            while i < end, buf[i] == A.space { i += 1 }
        }
        // `key:` (plain or quoted).
        let ks = i
        var ke = -1
        if at(i) == A.dq || at(i) == A.sq {
            let qe = scanQuoted(i + 1, quote: buf[i], escapes: buf[i] == A.dq)
            var k = qe
            while k < end, buf[k] == A.space { k += 1 }
            if at(k) == A.colon, k + 1 == end || isSpace(at(k + 1)) { ke = qe; i = k + 1 }
        } else {
            var k = i
            while k < end {
                let c = buf[k]
                if c == A.colon, k + 1 == end || isSpace(at(k + 1)) { ke = k; break }
                if c == A.hash, k > i, isSpace(buf[k - 1]) { break }
                if c == A.lbrace || c == A.lbracket || c == A.dq || c == A.sq, k == i { break }
                k += 1
            }
            if ke > ks { i = ke + 1 } else { ke = -1 }
        }
        if ke > ks { emit(ks, ke, .attribute) }
        yamlValue(lineIndent: indent)
    }

    mutating func yamlValue(lineIndent: UInt16) {
        while i < end, isSpace(buf[i]) { i += 1 }
        guard i < end else { return }
        let c = buf[i]
        if c == A.pipe || c == A.gt {
            var k = i + 1
            while k < end, buf[k] == A.minus || buf[k] == A.plus || isDigit(buf[k]) { k += 1 }
            emit(i, k, .keyword)
            i = k
            state.mode = .blockScalar
            state.depth = lineIndent
            while i < end, isSpace(buf[i]) { i += 1 }
            if at(i) == A.hash { emit(i, end, .comment); i = end }
            return
        }
        while i < end {
            let c = buf[i]
            if isSpace(c) || c == A.comma || c == A.lbracket || c == A.rbracket || c == A.lbrace || c == A.rbrace { i += 1; continue }
            if c == A.hash, i == lineStart || isSpace(buf[i - 1]) { emit(i, end, .comment); i = end; return }
            if c == A.dq || c == A.sq {
                let s = i
                i = scanQuoted(i + 1, quote: c, escapes: c == A.dq)
                emit(s, i, .string)
                continue
            }
            if c == A.amp || c == A.star, isIdentChar(at(i + 1)) {
                let s = i
                i += 1
                while i < end, !isSpace(buf[i]), buf[i] != A.comma, buf[i] != A.rbracket, buf[i] != A.rbrace { i += 1 }
                emit(s, i, .variable)
                continue
            }
            if c == A.bang {
                let s = i
                while i < end, !isSpace(buf[i]) { i += 1 }
                emit(s, i, .type)
                continue
            }
            // A plain scalar, up to ` #`, a flow separator or a nested `key:`.
            let s = i
            while i < end {
                let d = buf[i]
                if d == A.hash, isSpace(buf[i - 1]) { break }
                if d == A.comma || d == A.rbracket || d == A.rbrace { break }
                if d == A.colon, i + 1 == end || isSpace(at(i + 1)) { break }
                i += 1
            }
            var e = i
            while e > s, isSpace(buf[e - 1]) { e -= 1 }
            if at(i) == A.colon {
                emit(s, e, .attribute)
                i += 1
                continue
            }
            emit(s, e, scalarKind(s, e))
        }
    }

    func scalarKind(_ s: Int, _ e: Int) -> SyntaxKind {
        if let w = word(s, e, lower: true), ["true", "false", "yes", "no", "on", "off", "null", "~"].contains(w) { return .keyword }
        var k = s
        if at(k) == A.minus || at(k) == A.plus { k += 1 }
        if k < e, isDigit(buf[k]) || (buf[k] == A.dot && isDigit(at(k + 1))) {
            var allNumeric = true
            for j in k..<e where !(isHex(buf[j]) || buf[j] == A.dot || buf[j] == A.underscore || buf[j] == 120 || buf[j] == 111
                                  || buf[j] == A.minus || buf[j] == A.plus || buf[j] == A.colon || buf[j] == 84 || buf[j] == 90) {
                allNumeric = false
                break
            }
            if allNumeric { return .number }
        }
        return .string
    }

    // MARK: INI / TOML / .env / .properties

    mutating func ini(toml: Bool) {
        let delims: [(text: [UInt16], escapes: Bool)] = [(u("\"\"\""), true), (u("'''"), false)]
        if state.mode == .string {
            let d = delims[Int(min(Int(state.delim), 1))]
            let s = i
            var closed = false
            while i < end {
                if d.escapes, buf[i] == A.backslash { i += 2; continue }
                if matches(d.text, i) { i += 3; closed = true; break }
                i += 1
            }
            i = min(i, end)
            emit(s, i, .string)
            if !closed { return }
            state.mode = .normal
            iniValue(toml: toml, delims: delims)
            return
        }
        while i < end, isSpace(buf[i]) { i += 1 }
        guard i < end else { return }
        let c = buf[i]
        if c == A.hash || (c == A.semicolon && !toml) || (c == A.bang && !toml) { emit(i, end, .comment); i = end; return }
        if c == A.lbracket {
            let s = i
            var k = i
            while k < end, buf[k] != A.rbracket { k += 1 }
            while at(k) == A.rbracket { k += 1 }
            emit(s, k, .type)
            i = k
            while i < end, isSpace(buf[i]) { i += 1 }
            if at(i) == A.hash || at(i) == A.semicolon { emit(i, end, .comment); i = end }
            return
        }
        // key = value  (also `key: value` in .properties, `export KEY=…` in .env)
        var k = i
        if !toml, matches(u("export "), k) { emit(k, k + 6, .keyword); k += 7; i = k }
        let ks = k
        while k < end, buf[k] != A.eq, !(buf[k] == A.colon && !toml) {
            if (buf[k] == A.dq || buf[k] == A.sq) && toml { k = scanQuoted(k + 1, quote: buf[k], escapes: buf[k] == A.dq); continue }
            k += 1
        }
        guard k < end else { return }
        var ke = k
        while ke > ks, isSpace(buf[ke - 1]) { ke -= 1 }
        emit(ks, ke, .attribute)
        i = k + 1
        iniValue(toml: toml, delims: delims)
    }

    mutating func iniValue(toml: Bool, delims: [(text: [UInt16], escapes: Bool)]) {
        if !toml {
            while i < end, isSpace(buf[i]) { i += 1 }
            guard i < end else { return }
            var e = end
            // A trailing ` ; comment` / ` # comment`.
            var k = i
            while k < end { if (buf[k] == A.hash || buf[k] == A.semicolon), k > i, isSpace(buf[k - 1]) { e = k; break }; k += 1 }
            var ve = e
            while ve > i, isSpace(buf[ve - 1]) { ve -= 1 }
            emit(i, ve, scalarKind(i, ve) == .number ? .number : (scalarKind(i, ve) == .keyword ? .keyword : .string))
            if e < end { emit(e, end, .comment) }
            i = end
            return
        }
        while i < end {
            let c = buf[i]
            if isSpace(c) || c == A.comma || c == A.lbracket || c == A.rbracket || c == A.lbrace || c == A.rbrace || c == A.eq { i += 1; continue }
            if c == A.hash { emit(i, end, .comment); i = end; return }
            if let idx = delims.firstIndex(where: { matches($0.text, i) }) {
                let s = i
                i += 3
                var closed = false
                let d = delims[idx]
                while i < end {
                    if d.escapes, buf[i] == A.backslash { i += 2; continue }
                    if matches(d.text, i) { i += 3; closed = true; break }
                    i += 1
                }
                i = min(i, end)
                emit(s, i, .string)
                if !closed { state.mode = .string; state.delim = UInt8(idx); return }
                continue
            }
            if c == A.dq || c == A.sq {
                let s = i
                i = scanQuoted(i + 1, quote: c, escapes: c == A.dq)
                emit(s, i, .string)
                continue
            }
            let s = i
            while i < end, !isSpace(buf[i]), buf[i] != A.comma, buf[i] != A.rbracket, buf[i] != A.rbrace, buf[i] != A.eq { i += 1 }
            if at(i) == A.eq || isKeyEquals(i) { emit(s, i, .attribute); continue } // inline-table key
            let kind = scalarKind(s, i)
            if kind != .string { emit(s, i, kind) }
        }
    }

    func isKeyEquals(_ j: Int) -> Bool {
        var j = j
        while j < end, isSpace(buf[j]) { j += 1 }
        return at(j) == A.eq
    }
}
