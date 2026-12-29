import CBridge
import Foundation
import MelonKit

/// What the app passes when it starts the library.
nonisolated struct StartOptions: Decodable {
    var filesDir: String
    var cacheDir: String
    /// `MELON_*` switches from the launch intent (demo and test hooks), set before MelonKit reads them.
    var env: [String: String]
    var tablet: Bool
    var dark: Bool
    /// The app's language and its catalog (Kotlin reads it from the assets).
    var language: String
    var catalog: String
}

@_cdecl("melon_start") public nonisolated func melonStart(_ json: UnsafePointer<CChar>) {
    guard let options = try? JSONDecoder().decode(StartOptions.self, from: Data(String(cString: json).utf8)) else {
        fatalError("melon_start: bad options")
    }
    // Foundation's Application Support and Caches live under HOME.
    setenv("HOME", options.filesDir, 1)
    setenv("TMPDIR", options.cacheDir, 1)
    setenv("MELON_MOBILE_HOME", options.filesDir + "/MelonKit", 1)
    for (key, value) in options.env where key.hasPrefix("MELON_") { setenv(key, value, 1) }
    L10n.load(language: options.language, data: Data(options.catalog.utf8))
    MelonPlatform.socketOpener = { try await HostSocket.open(url: $0, subprotocols: $1, timeout: $2) }
    melon_install_main_loop()
    DefaultsStore.install()
    MainActor.assumeIsolated {
        PlatformSetup.install()
        AppHost.start(options)
    }
}

/// A question answered at once (`Bridge.immediate`). Only from the UI thread, which is the MainActor's.
@_cdecl("melon_query") public nonisolated func melonQuery(_ name: UnsafePointer<CChar>, _ bytes: UnsafePointer<UInt8>, _ length: Int32,
                                                          _ outLength: UnsafeMutablePointer<Int32>) -> UnsafeMutablePointer<UInt8>? {
    let name = String(cString: name)
    let payload = Data(bytes: bytes, count: Int(length))
    let answer = MainActor.assumeIsolated { Bridge.answer(name, payload) }
    outLength.pointee = Int32(answer?.count ?? 0)
    guard let answer, !answer.isEmpty, let out = malloc(answer.count) else { return nil }
    let pointer = out.assumingMemoryBound(to: UInt8.self)
    answer.copyBytes(to: pointer, count: answer.count)
    return pointer
}

@_cdecl("melon_command") public nonisolated func melonCommand(_ kind: Int32, _ id: Int32, _ name: UnsafePointer<CChar>, _ bytes: UnsafePointer<UInt8>, _ length: Int32) {
    let name = String(cString: name)
    let payload = Data(bytes: bytes, count: Int(length))
    // Queued rather than run here: Kotlin may be calling from inside a composition.
    Task { @MainActor in Bridge.receive(kind: Int(kind), id: Int(id), name: name, payload: payload) }
}
