import Foundation

/// JSON writing that can't crash the app. `JSONSerialization.data(withJSONObject:)` raises an Objective-C exception
/// (which `try?` doesn't catch, so the app aborts) when the top level isn't an array or dictionary, or when anything inside
/// isn't a JSON type (NaN, a Date, a Swift value). This checks first and returns nil instead. Bare top-level values
/// (a string, a number, `NSNull`) are written as JSON fragments.
enum SafeJSON {
    static func data(_ object: Any, options: JSONSerialization.WritingOptions = []) -> Data? {
        if JSONSerialization.isValidJSONObject(object) {
            return try? JSONSerialization.data(withJSONObject: object, options: options)
        }
        // A fragment: validate it inside an array, then write it on its own.
        guard JSONSerialization.isValidJSONObject([object]) else { return nil }
        return try? JSONSerialization.data(withJSONObject: object, options: options.union(.fragmentsAllowed))
    }

    static func string(_ object: Any, options: JSONSerialization.WritingOptions = []) -> String? {
        data(object, options: options).map { String(decoding: $0, as: UTF8.self) }
    }
}
