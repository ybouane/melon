import SwiftUI
import MelonKit

@main
struct MelonMobileApp: App {
    @State private var services = MelonServices()
    var body: some Scene {
        WindowGroup { Text("Melon \(services.spaces.spaces.count)") }
    }
}
