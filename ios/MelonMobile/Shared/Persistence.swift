import Foundation

/// Small JSON files in Application Support/Melon. Writes are coalesced so a burst of navigations saves once.
@MainActor
final class JSONFile<Value: Codable> {
    let url: URL
    private var pending: Task<Void, Never>?

    init(_ name: String) {
        let dir = JSONFile.directory
        url = dir.appending(path: "\(name).json")
    }

    static var directory: URL {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? URL(filePath: NSTemporaryDirectory())
        let dir = base.appending(path: "Melon", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func load() -> Value? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        let d = JSONDecoder()
        d.dateDecodingStrategy = .secondsSince1970
        if let value = try? d.decode(Value.self, from: data) { return value }
        // Kept aside: the next save writes over a file that didn't read back.
        let copy = url.appendingPathExtension("corrupt")
        try? FileManager.default.removeItem(at: copy)
        try? FileManager.default.copyItem(at: url, to: copy)
        return nil
    }

    /// Saves after a short delay; a newer value replaces a pending one.
    func save(_ value: Value, delay: Duration = .milliseconds(400)) {
        pending?.cancel()
        pending = Task { [url] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            Self.write(value, to: url)
        }
    }

    func saveNow(_ value: Value) {
        pending?.cancel(); pending = nil
        Self.write(value, to: url)
    }

    private static func write(_ value: Value, to url: URL) {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .secondsSince1970
        guard let data = try? e.encode(value) else { return }
        try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
