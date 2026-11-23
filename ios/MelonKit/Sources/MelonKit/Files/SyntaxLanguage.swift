import Foundation

/// The languages the Files tool highlights, picked from a file's name (and its shebang for extension-less scripts).
public enum SyntaxLanguage: String, Sendable, CaseIterable, Hashable {
    case swift, javascript, typescript, json, python, go, rust, c, cpp, objc, java, kotlin, ruby, php
    case html, xml, css, scss, markdown, yaml, toml, ini, shell, sql, dockerfile, plain

    /// A short name for the UI ("Swift", "TypeScript").
    public var title: String {
        switch self {
        case .swift: "Swift"
        case .javascript: "JavaScript"
        case .typescript: "TypeScript"
        case .json: "JSON"
        case .python: "Python"
        case .go: "Go"
        case .rust: "Rust"
        case .c: "C"
        case .cpp: "C++"
        case .objc: "Objective-C"
        case .java: "Java"
        case .kotlin: "Kotlin"
        case .ruby: "Ruby"
        case .php: "PHP"
        case .html: "HTML"
        case .xml: "XML"
        case .css: "CSS"
        case .scss: "SCSS"
        case .markdown: "Markdown"
        case .yaml: "YAML"
        case .toml: "TOML"
        case .ini: "INI"
        case .shell: "Shell"
        case .sql: "SQL"
        case .dockerfile: "Dockerfile"
        case .plain: "Plain Text"
        }
    }

    static let byExtension: [String: SyntaxLanguage] = [
        "swift": .swift,
        "js": .javascript, "mjs": .javascript, "cjs": .javascript, "jsx": .javascript,
        "ts": .typescript, "mts": .typescript, "cts": .typescript, "tsx": .typescript,
        "json": .json, "jsonc": .json, "json5": .json, "webmanifest": .json, "babelrc": .json, "eslintrc": .json, "prettierrc": .json,
        "py": .python, "pyw": .python, "pyi": .python,
        "go": .go,
        "rs": .rust,
        "c": .c, "h": .c,
        "cc": .cpp, "cpp": .cpp, "cxx": .cpp, "hpp": .cpp, "hh": .cpp, "hxx": .cpp, "ino": .cpp,
        "m": .objc, "mm": .objc,
        "java": .java,
        "kt": .kotlin, "kts": .kotlin, "gradle": .kotlin,
        "rb": .ruby, "rake": .ruby, "gemspec": .ruby, "podspec": .ruby,
        "php": .php, "phtml": .php,
        "html": .html, "htm": .html, "xhtml": .html, "vue": .html, "svelte": .html,
        "xml": .xml, "plist": .xml, "svg": .xml, "xib": .xml, "storyboard": .xml, "csproj": .xml, "xcscheme": .xml, "entitlements": .xml,
        "css": .css,
        "scss": .scss, "sass": .scss, "less": .scss,
        "md": .markdown, "markdown": .markdown, "mdx": .markdown,
        "yml": .yaml, "yaml": .yaml,
        "toml": .toml,
        "ini": .ini, "cfg": .ini, "conf": .ini, "properties": .ini, "editorconfig": .ini, "gitconfig": .ini, "env": .ini,
        "sh": .shell, "bash": .shell, "zsh": .shell, "fish": .shell, "ksh": .shell, "command": .shell,
        "zshrc": .shell, "bashrc": .shell, "profile": .shell, "zprofile": .shell, "bash_profile": .shell,
        "sql": .sql, "psql": .sql,
        "dockerfile": .dockerfile, "containerfile": .dockerfile,
        "txt": .plain, "text": .plain, "log": .plain, "csv": .plain, "tsv": .plain, "gitignore": .plain, "dockerignore": .plain,
        "npmrc": .ini, "nvmrc": .plain, "diff": .plain, "patch": .plain, "rst": .plain, "tex": .plain, "srt": .plain,
    ]

    static let byName: [String: SyntaxLanguage] = [
        "dockerfile": .dockerfile, "containerfile": .dockerfile,
        "makefile": .shell, "gnumakefile": .shell, "justfile": .shell, "procfile": .shell,
        "gemfile": .ruby, "rakefile": .ruby, "podfile": .ruby, "brewfile": .ruby, "fastfile": .ruby, "appfile": .ruby,
        "package.resolved": .json, "cargo.lock": .toml, "pipfile": .toml,
        "license": .plain, "licence": .plain, "readme": .markdown, "authors": .plain, "changelog": .markdown, "notice": .plain,
        "copying": .plain, "codeowners": .plain, ".env": .ini,
    ]

    /// The file's lowercased extension: the part after the last dot, where a leading dot ("`.zshrc`") counts as one.
    public static func fileExtension(of path: String) -> String {
        let name = (path as NSString).lastPathComponent.lowercased()
        guard let dot = name.lastIndex(of: ".") else { return "" }
        return String(name[name.index(after: dot)...])
    }

    /// The language a file is written in, from its name, or nil when the name says nothing (sniff the content).
    public static func detect(path: String) -> SyntaxLanguage? {
        let name = (path as NSString).lastPathComponent.lowercased()
        if let l = byName[name] { return l }
        if name.hasPrefix("dockerfile") || name.hasSuffix(".dockerfile") { return .dockerfile }
        if name.hasPrefix(".env") { return .ini }
        let ext = fileExtension(of: name)
        return byExtension[ext]
    }

    /// The language of extension-less text from its first line (`#!/usr/bin/env python3`, `<?xml`, `<!doctype html>`).
    public static func detect(firstLine raw: String) -> SyntaxLanguage? {
        let line = raw.trimmingCharacters(in: .whitespaces).lowercased()
        if line.hasPrefix("#!") {
            let words = line.dropFirst(2).split(whereSeparator: { $0 == " " || $0 == "/" })
            let interp = words.last(where: { !$0.hasPrefix("-") && $0 != "env" }) ?? ""
            if interp.hasPrefix("python") { return .python }
            if ["sh", "bash", "zsh", "dash", "ksh", "fish"].contains(where: { interp.hasPrefix($0) }) { return .shell }
            if interp.hasPrefix("node") || interp.hasPrefix("deno") || interp.hasPrefix("bun") { return .javascript }
            if interp.hasPrefix("ruby") { return .ruby }
            if interp.hasPrefix("php") { return .php }
            if interp.hasPrefix("swift") { return .swift }
            return .shell
        }
        if line.hasPrefix("<?xml") { return .xml }
        if line.hasPrefix("<!doctype html") || line.hasPrefix("<html") { return .html }
        if line.hasPrefix("<?php") { return .php }
        return nil
    }

    /// Name first, then the first line, then plain text.
    public static func detect(path: String, firstLine: String?) -> SyntaxLanguage {
        if let l = detect(path: path), l != .plain || firstLine == nil { return l }
        if let firstLine, let l = detect(firstLine: firstLine) { return l }
        return detect(path: path) ?? .plain
    }
}
