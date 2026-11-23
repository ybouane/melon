import Foundation

/// How the Files tool shows a file.
public enum FilePreviewKind: Hashable, Sendable {
    /// Text or code, highlighted as this language.
    case text(SyntaxLanguage)
    case image
    /// Rendered by WebKit (UIImage can't draw SVG); its source can be shown as XML too.
    case svg
    case video
    case audio
    case pdf
    /// Office/iWork/RTF/3D files QuickLook can usually show.
    case document
    case archive
    /// Anything else: offered for download only.
    case binary

    public var isText: Bool { if case .text = self { true } else { false } }
    /// Whether "Save to Photos" makes sense.
    public var savesToPhotos: Bool { self == .image || self == .video }
}

public enum FileTypes {
    static let images: Set<String> = ["png", "jpg", "jpeg", "gif", "heic", "heif", "webp", "bmp", "tif", "tiff", "ico", "avif", "jfif"]
    static let videos: Set<String> = ["mp4", "mov", "m4v", "webm", "mkv", "avi", "3gp", "mpg", "mpeg", "ts"]
    static let audios: Set<String> = ["mp3", "m4a", "aac", "wav", "aif", "aiff", "caf", "flac", "ogg", "opus", "oga"]
    static let documents: Set<String> = [
        "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key", "rtf", "rtfd", "usdz", "reality", "epub", "ics", "vcf",
    ]
    static let archives: Set<String> = ["zip", "gz", "tgz", "tar", "bz2", "xz", "7z", "rar", "dmg", "pkg", "ipa", "apk", "jar", "zst"]
    static let binaries: Set<String> = [
        "exe", "dll", "so", "dylib", "a", "o", "bin", "dat", "db", "sqlite", "sqlite3", "wasm", "class", "pyc", "ttf", "otf",
        "woff", "woff2", "psd", "sketch", "fig", "car", "nib", "mlmodel", "data",
    ]

    /// The kind from the name alone; nil when the name doesn't say (sniff the first bytes with `sniff`).
    public static func kind(forPath path: String) -> FilePreviewKind? {
        let ext = SyntaxLanguage.fileExtension(of: path)
        if ext == "svg" { return .svg }
        if ext == "ts" { return .text(.typescript) } // TypeScript far outnumbers MPEG transport streams in a repo.
        if images.contains(ext) { return .image }
        if videos.contains(ext) { return .video }
        if audios.contains(ext) { return .audio }
        if ext == "pdf" { return .pdf }
        if documents.contains(ext) { return .document }
        if archives.contains(ext) { return .archive }
        if binaries.contains(ext) { return .binary }
        if let lang = SyntaxLanguage.detect(path: path) { return .text(lang) }
        return nil
    }

    /// The kind from the file's first bytes (falls back to the name, then text-or-binary).
    public static func sniff(_ head: Data, path: String) -> FilePreviewKind {
        if let magic = magic(head) {
            // A name that says text wins over a weak guess (an `.md` that happens to start with "ID3"…).
            if case .text = kind(forPath: path) ?? .binary, magic == .audio { return kind(forPath: path)! }
            return magic
        }
        if let named = kind(forPath: path) { return named }
        guard looksLikeText(head) else { return .binary }
        let firstLine = String(decoding: head.prefix(200).prefix(while: { $0 != 10 }), as: UTF8.self)
        if firstLine.lowercased().contains("<svg") { return .svg }
        return .text(SyntaxLanguage.detect(path: path, firstLine: firstLine))
    }

    /// A container format recognized by its signature, or nil.
    public static func magic(_ d: Data) -> FilePreviewKind? {
        let b = [UInt8](d.prefix(512))
        func has(_ sig: [UInt8], at off: Int = 0) -> Bool {
            b.count >= off + sig.count && Array(b[off..<(off + sig.count)]) == sig
        }
        func ascii(_ s: String, at off: Int = 0) -> Bool { has(Array(s.utf8), at: off) }
        if has([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return .image }
        if has([0xFF, 0xD8, 0xFF]) { return .image }
        if ascii("GIF87a") || ascii("GIF89a") { return .image }
        if ascii("RIFF"), ascii("WEBP", at: 8) { return .image }
        if ascii("RIFF"), ascii("WAVE", at: 8) { return .audio }
        if ascii("RIFF"), ascii("AVI ", at: 8) { return .video }
        if ascii("BM"), b.count > 14, b[6] == 0, b[7] == 0 { return .image }
        if has([0x49, 0x49, 0x2A, 0x00]) || has([0x4D, 0x4D, 0x00, 0x2A]) { return .image }
        if has([0x00, 0x00, 0x01, 0x00]) { return .image } // .ico
        if ascii("%PDF") { return .pdf }
        if ascii("ftyp", at: 4), b.count >= 12 {
            let brand = String(decoding: b[8..<12], as: UTF8.self)
            if ["heic", "heix", "hevc", "heim", "heis", "mif1", "msf1", "avif", "avis"].contains(brand) { return .image }
            if ["M4A ", "M4B ", "M4P "].contains(brand) { return .audio }
            return .video // isom, mp41, mp42, qt  , M4V , 3gp…
        }
        if has([0x1A, 0x45, 0xDF, 0xA3]) { return .video } // Matroska / WebM
        if ascii("ID3") || has([0xFF, 0xFB]) || has([0xFF, 0xF3]) || has([0xFF, 0xF2]) { return .audio }
        if ascii("fLaC") || ascii("OggS") || ascii("caff") { return .audio }
        if ascii("FORM"), ascii("AIFF", at: 8) || ascii("AIFC", at: 8) { return .audio }
        if has([0x50, 0x4B, 0x03, 0x04]) || has([0x50, 0x4B, 0x05, 0x06]) { return .archive } // zip (also docx/xlsx: named first)
        if has([0x1F, 0x8B]) || ascii("BZh") || has([0xFD, 0x37, 0x7A, 0x58, 0x5A, 0x00]) || has([0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]) {
            return .archive
        }
        if ascii("ustar", at: 257) { return .archive }
        if ascii("SQLite format 3") { return .binary }
        if has([0xCF, 0xFA, 0xED, 0xFE]) || has([0xCA, 0xFE, 0xBA, 0xBE]) || has([0x7F, 0x45, 0x4C, 0x46]) { return .binary } // Mach-O, ELF
        if has([0x00, 0x61, 0x73, 0x6D]) { return .binary } // wasm
        if ascii("bplist") { return .binary }
        return nil
    }

    /// No NUL bytes and (almost) valid UTF-8 in the sample: show it as text. A cut-off multi-byte character at the very
    /// end of the sample is fine.
    public static func looksLikeText(_ d: Data) -> Bool {
        let sample = d.prefix(8192)
        if sample.isEmpty { return true }
        if sample.contains(0) { return false }
        if sample.starts(with: [0xFF, 0xFE]) || sample.starts(with: [0xFE, 0xFF]) { return true } // UTF-16 BOM
        var trimmed = Data(sample)
        for _ in 0..<3 where String(data: trimmed, encoding: .utf8) == nil && !trimmed.isEmpty { trimmed.removeLast() }
        guard String(data: trimmed, encoding: .utf8) != nil else { return false }
        // Mostly control characters (other than tab/newline/CR/FF/ESC) means binary.
        let controls = sample.reduce(0) { $0 + (($1 < 32 && ![9, 10, 12, 13, 27].contains($1)) ? 1 : 0) }
        return controls * 50 < sample.count
    }

    /// Decode text bytes (UTF-8, UTF-16 with BOM, else Latin-1 so nothing is lost).
    public static func decodeText(_ d: Data) -> String {
        if d.starts(with: [0xEF, 0xBB, 0xBF]) { return String(decoding: d.dropFirst(3), as: UTF8.self) }
        if d.starts(with: [0xFF, 0xFE]) || d.starts(with: [0xFE, 0xFF]) { return String(data: d, encoding: .utf16) ?? "" }
        if let s = String(data: d, encoding: .utf8) { return s }
        return String(data: d, encoding: .isoLatin1) ?? String(decoding: d, as: UTF8.self)
    }

    /// An SF Symbol for a row in the file list.
    public static func symbol(forPath path: String, isDirectory: Bool) -> String {
        if isDirectory { return "folder.fill" }
        switch kind(forPath: path) {
        case .image, .svg: return "photo"
        case .video: return "film"
        case .audio: return "waveform"
        case .pdf: return "doc.richtext"
        case .document: return "doc.text.image"
        case .archive: return "doc.zipper"
        case .binary: return "doc"
        case .text(let lang):
            switch lang {
            case .plain: return "doc.text"
            case .markdown: return "doc.text"
            case .json, .yaml, .toml, .ini, .xml: return "curlybraces"
            default: return "chevron.left.forwardslash.chevron.right"
            }
        case nil: return "doc"
        }
    }
}
