import Foundation

/// A run of terminal output with the same SGR colors and weights.
struct AnsiSpan: Equatable, Sendable {
    enum Tint: Equatable, Sendable {
        /// One of the eight basic colors.
        case basic(Int)
        case rgb(Int, Int, Int)
    }
    var text: String
    var color: Tint?
    var bold = false
    var dim = false
    var italic = false
    var underline = false
}

/// SGR colors and weights from terminal output; other escape sequences are dropped, and a carriage return rewrites its
/// line (progress bars).
enum AnsiParser {
    static func spans(_ s: String) -> [AnsiSpan] {
        var out: [AnsiSpan] = []
        var fg: AnsiSpan.Tint?
        var bold = false, dim = false, italic = false, underline = false
        func append(_ t: String) {
            guard !t.isEmpty else { return }
            out.append(AnsiSpan(text: t, color: fg, bold: bold, dim: dim, italic: italic, underline: underline))
        }
        // Carriage returns: keep what follows the last one on each line.
        let lines = s.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false)
            .map { l in l.split(separator: "\r", omittingEmptySubsequences: false).last.map(String.init) ?? "" }
        let text = lines.joined(separator: "\n")
        var buf = ""
        var i = text.unicodeScalars.startIndex
        let scalars = text.unicodeScalars
        while i < scalars.endIndex {
            let c = scalars[i]
            if c == "\u{1B}" {
                let next = scalars.index(after: i)
                if next < scalars.endIndex, scalars[next] == "[" {
                    // CSI: parameters, then a final byte.
                    var j = scalars.index(after: next)
                    var params = ""
                    while j < scalars.endIndex, !(0x40...0x7E).contains(scalars[j].value) { params.unicodeScalars.append(scalars[j]); j = scalars.index(after: j) }
                    if j < scalars.endIndex, scalars[j] == "m" {
                        append(buf); buf = ""
                        var codes = params.split(separator: ";").map { Int($0) ?? 0 }
                        if codes.isEmpty { codes = [0] }
                        var k = 0
                        while k < codes.count {
                            let n = codes[k]
                            switch n {
                            case 0: fg = nil; bold = false; dim = false; italic = false; underline = false
                            case 1: bold = true
                            case 2: dim = true
                            case 3: italic = true
                            case 4: underline = true
                            case 22: bold = false; dim = false
                            case 23: italic = false
                            case 24: underline = false
                            case 30...37: fg = .basic(n - 30)
                            case 90...97: fg = .basic(n - 90)
                            case 39: fg = nil
                            case 38:
                                // 38;5;n or 38;2;r;g;b: approximate with the nearest basic color.
                                if k + 1 < codes.count, codes[k + 1] == 5, k + 2 < codes.count { fg = .basic(codes[k + 2] % 8); k += 2 }
                                else if k + 1 < codes.count, codes[k + 1] == 2, k + 4 < codes.count {
                                    fg = .rgb(codes[k + 2], codes[k + 3], codes[k + 4]); k += 4
                                }
                            default: break
                            }
                            k += 1
                        }
                    }
                    i = j < scalars.endIndex ? scalars.index(after: j) : j
                    continue
                } else if next < scalars.endIndex, scalars[next] == "]" {
                    // OSC: up to BEL or ESC \.
                    var j = scalars.index(after: next)
                    while j < scalars.endIndex, scalars[j] != "\u{07}", scalars[j] != "\u{1B}" { j = scalars.index(after: j) }
                    if j < scalars.endIndex, scalars[j] == "\u{1B}" { j = scalars.index(after: j) }
                    i = j < scalars.endIndex ? scalars.index(after: j) : j
                    continue
                }
                i = next < scalars.endIndex ? scalars.index(after: next) : next
                continue
            }
            buf.unicodeScalars.append(c)
            i = scalars.index(after: i)
        }
        append(buf)
        return out
    }
}
