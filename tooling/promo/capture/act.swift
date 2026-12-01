import AppKit
let pid = pid_t(CommandLine.arguments[1])!
if let app = NSRunningApplication(processIdentifier: pid) {
    let ok = app.activate(options: [.activateAllWindows])
    print("activate:", ok, "isActive:", app.isActive)
    Thread.sleep(forTimeInterval: 0.8)
    print("isActive now:", app.isActive)
}
