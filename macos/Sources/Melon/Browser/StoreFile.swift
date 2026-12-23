import Foundation

/// The JSON files behind open tabs, folders and history.
///
/// Reading: a damaged file used to read as an empty one, and the next save then wrote that emptiness over it. Now it is set
/// aside, what can still be read of it is used, else the copy from the last good start. Writing: off the main thread, the
/// newest state of each file at most twice a second (history was encoded and written whole at every page visit, holding
/// the interface up).
@MainActor
enum StoreFile {
    private static let queue = DispatchQueue(label: "melon.store-file", qos: .utility)
    private static var pending: [URL: @Sendable () -> Void] = [:]
    private static var scheduled = false
    static var delay = 0.5
    /// Files whose copy was made, and damaged ones kept, in this run: history is read again for every new tab.
    static var copied = Set<URL>(), setAside = Set<URL>()

    static func save<T: Encodable>(_ value: T, to file: URL) {
        // The value is a copy: the queue encodes it while the app goes on changing its own.
        let box = Sent(value)
        pending[file] = { Log.attempt("save \(file.lastPathComponent)") { try JSONEncoder().encode(box.value).write(to: file, options: .atomic) } }
        guard !scheduled else { return }
        scheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { MainActor.assumeIsolated { send() } }
    }

    private static func send() {
        scheduled = false
        let work = pending
        pending = [:]
        for job in work.values { queue.async(execute: job) }
    }

    /// Everything saved so far is on disk when this returns: before a file is read, and when Melon quits.
    static func flush() {
        send()
        queue.sync {}
    }

    /// A list, without the entries that can't be read. Nil: there is none.
    static func list<T: Decodable>(_ type: T.Type, from file: URL) -> [T]? {
        read(file) { data in
            if let all = try? JSONDecoder().decode([T].self, from: data) { return (all, true) }
            guard let some = try? JSONDecoder().decode([Readable<T>].self, from: data).compactMap(\.value), !some.isEmpty else { return nil }
            return (some, false)
        }
    }

    static func value<T: Decodable>(_ type: T.Type, from file: URL) -> T? {
        read(file) { data in (try? JSONDecoder().decode(T.self, from: data)).map { ($0, true) } }
    }

    /// `decode` gives what it could read, and whether that is all of it.
    private static func read<T>(_ file: URL, _ decode: (Data) -> (T, whole: Bool)?) -> T? {
        flush()
        guard let data = try? Data(contentsOf: file) else {
            // Not there (never saved, or removed) is no reason for the copy; there but unreadable is.
            return FileManager.default.fileExists(atPath: file.path) ? readCopy(file, decode) : nil
        }
        let found = decode(data)
        if let found, found.whole {
            if copied.insert(file).inserted, (try? Data(contentsOf: copy(of: file))) != data {
                Log.attempt("copy \(file.lastPathComponent)") { try data.write(to: copy(of: file), options: .atomic) }
            }
            return found.0
        }
        if setAside.insert(file).inserted {
            let aside = file.deletingLastPathComponent()
                .appendingPathComponent("\(damagedPrefix(file))\(Int(Date().timeIntervalSince1970 * 1000)).json")
            Log.attempt("set the damaged \(file.lastPathComponent) aside") { try data.write(to: aside, options: .atomic) }
            NSLog("%@", "[Melon] \(file.lastPathComponent) is damaged: kept as \(aside.lastPathComponent)")
        }
        return found?.0 ?? readCopy(file, decode)
    }

    private static func readCopy<T>(_ file: URL, _ decode: (Data) -> (T, whole: Bool)?) -> T? {
        (try? Data(contentsOf: copy(of: file))).flatMap(decode)?.0
    }

    /// Deletes the copies kept of a file, for something the person deleted from it.
    static func forgetCopies(of file: URL) {
        let dir = file.deletingLastPathComponent()
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        for n in names where n == copy(of: file).lastPathComponent || n.hasPrefix(damagedPrefix(file)) {
            try? FileManager.default.removeItem(at: dir.appendingPathComponent(n))
        }
    }

    private static func copy(of file: URL) -> URL { file.appendingPathExtension("bak") }
    private static func damagedPrefix(_ file: URL) -> String { file.deletingPathExtension().lastPathComponent + ".damaged-" }

    private struct Sent<T>: @unchecked Sendable {
        let value: T
        init(_ value: T) { self.value = value }
    }

    /// One entry of a list, or nothing when it can't be read.
    private struct Readable<T: Decodable>: Decodable {
        let value: T?
        init(from decoder: Decoder) throws { value = try? T(from: decoder) }
    }
}
