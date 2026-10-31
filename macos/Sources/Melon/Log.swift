import Foundation

/// Tiny logging helper so failures that matter are recorded instead of swallowed by `try?`.
/// Goes through NSLog (the shell's logger) with a stable "[Melon]" prefix.
enum Log {
    static func warn(_ context: String, _ error: Error) {
        NSLog("[Melon] %@ failed: %@", context, error.localizedDescription)
    }

    /// Run a throwing body; on failure log it (with `context`) and return nil.
    @discardableResult
    static func attempt<T>(_ context: String, _ body: () throws -> T) -> T? {
        do { return try body() } catch { warn(context, error); return nil }
    }

    /// Async variant of `attempt`.
    @discardableResult
    static func attemptAsync<T>(_ context: String, _ body: () async throws -> T) async -> T? {
        do { return try await body() } catch { warn(context, error); return nil }
    }
}
