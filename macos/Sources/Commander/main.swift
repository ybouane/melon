import AppKit

// Entry point for the native shell (PLAN.md §2.1). AppKit-cored: we own the NSApplication run
// loop and embed SwiftUI islands via NSHostingController. Top-level code runs on the main
// thread at launch, so we assume main-actor isolation to construct the (main-actor) delegate.
MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    app.run()
}
