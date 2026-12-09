import XCTest

/// Drives the app from a step file so a person (or a script) can walk any flow on a simulator without writing a test per
/// flow. Run with the step file and an output folder in the environment:
///
///     TEST_RUNNER_MELON_STEPS=/path/steps.txt TEST_RUNNER_MELON_OUT=/path/out \
///       xcodebuild test -project MelonMobile.xcodeproj -scheme MelonMobile -destination … -only-testing:MelonMobileUITests
///
/// One step per line: `launch [KEY=VALUE…]`, `tap <label or identifier>`, `doubletap <label or identifier>`, `tapat <x> <y>` (fractions of the window),
/// `type <text>`, `drag x1 y1 x2 y2 [speed]`, `holddrag x1 y1 x2 y2 hold [speed]`, `swipe up|down|left|right`, `rotate portrait|left|right`, `wait <seconds>`, `film <name> <frames> <interval>` (background screenshots during the next steps), `shot <name>` (PNG), `tree <name>` (accessibility
/// hierarchy). `#` starts a comment. A step that can't find its element is logged and the tour goes on.
@MainActor
final class ScriptedTour: XCTestCase {
    func testTour() throws {
        let env = ProcessInfo.processInfo.environment
        guard let stepsPath = env["MELON_STEPS"], let steps = try? String(contentsOfFile: stepsPath, encoding: .utf8) else {
            throw XCTSkip("no MELON_STEPS")
        }
        let out = URL(fileURLWithPath: env["MELON_OUT"] ?? NSTemporaryDirectory())
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        var log: [String] = []
        let app = XCUIApplication()

        func element(_ q: String) -> XCUIElement? {
            let any = app.descendants(matching: .any)
            // Prefer one that is on screen: hidden duplicates (zero-size accessibility shortcuts) can share a label.
            let named = any.matching(NSPredicate(format: "identifier == %@ OR label == %@", q, q))
            if named.firstMatch.waitForExistence(timeout: 3),
               let onScreen = named.allElementsBoundByIndex.first(where: { $0.exists && $0.isHittable }) { return onScreen }
            let byId = any.matching(identifier: q).firstMatch
            if byId.waitForExistence(timeout: 3) { return byId }
            let byLabel = any.matching(NSPredicate(format: "label == %@", q)).firstMatch
            if byLabel.exists { return byLabel }
            let contains = any.matching(NSPredicate(format: "label CONTAINS[c] %@", q)).firstMatch
            return contains.exists ? contains : nil
        }

        for raw in steps.split(separator: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") { continue }
            let parts = line.split(separator: " ", maxSplits: 1).map(String.init)
            let cmd = parts[0], arg = parts.count > 1 ? parts[1] : ""
            log.append("> \(line)")
            switch cmd {
            case "launch":
                app.launchEnvironment = [:]
                for kv in arg.split(separator: " ") {
                    let p = kv.split(separator: "=", maxSplits: 1).map(String.init)
                    if p.count == 2 { app.launchEnvironment[p[0]] = p[1] }
                }
                app.launch()
            case "tap":
                if let e = element(arg) {
                    if e.isHittable { e.tap() } else { e.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
                } else if case let b = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons[arg], b.waitForExistence(timeout: 2) {
                    b.tap()   // a system alert (notifications, location…) over the app
                } else { log.append("  !! not found: \(arg)") }
            case "longpress":
                // A context menu: press and hold an element.
                if let e = element(arg) { e.press(forDuration: 1.0) } else { log.append("  !! not found: \(arg)") }
            case "doubletap":
                if let e = element(arg) { e.doubleTap() } else { log.append("  !! not found: \(arg)") }
            case "tapat":
                let n = arg.split(separator: " ").compactMap { Double($0) }
                if n.count == 2 { app.coordinate(withNormalizedOffset: CGVector(dx: n[0], dy: n[1])).tap() }
            case "type":
                app.typeText(arg.replacingOccurrences(of: "\\n", with: "\n"))
            case "swipe":
                switch arg {
                case "up": app.swipeUp()
                case "down": app.swipeDown()
                case "left": app.swipeLeft()
                default: app.swipeRight()
                }
            case "drag":
                // drag x1 y1 x2 y2 [points per second] (normalized): press, then drag to the second point.
                let n = arg.split(separator: " ").compactMap { Double($0) }
                if n.count >= 4 {
                    let a = app.coordinate(withNormalizedOffset: CGVector(dx: n[0], dy: n[1]))
                    let b = app.coordinate(withNormalizedOffset: CGVector(dx: n[2], dy: n[3]))
                    let speed = n.count > 4 ? XCUIGestureVelocity(CGFloat(n[4])) : .fast
                    a.press(forDuration: 0.15, thenDragTo: b, withVelocity: speed, thenHoldForDuration: n.count > 4 ? 0.4 : 0)
                }
            case "holddrag":
                // holddrag x1 y1 x2 y2 hold [points per second] (normalized): press and hold, then slide to the second point.
                let n = arg.split(separator: " ").compactMap { Double($0) }
                if n.count >= 5 {
                    let a = app.coordinate(withNormalizedOffset: CGVector(dx: n[0], dy: n[1]))
                    let b = app.coordinate(withNormalizedOffset: CGVector(dx: n[2], dy: n[3]))
                    let speed = n.count > 5 ? XCUIGestureVelocity(CGFloat(n[5])) : .slow
                    a.press(forDuration: n[4], thenDragTo: b, withVelocity: speed, thenHoldForDuration: 0.3)
                }
            case "film":
                // film <name> <frames> <interval>: screenshots in the background while the next steps run (mid-gesture frames).
                let p = arg.split(separator: " ").map(String.init)
                if p.count == 3, let count = Int(p[1]), let interval = Double(p[2]) {
                    let name = p[0], dir = out
                    Thread.detachNewThread {
                        for i in 0..<count {
                            let png = XCUIScreen.main.screenshot().pngRepresentation
                            try? png.write(to: dir.appendingPathComponent(String(format: "%@-%02d.png", name, i)))
                            Thread.sleep(forTimeInterval: interval)
                        }
                    }
                }
            case "rotate":
                XCUIDevice.shared.orientation = arg == "left" ? .landscapeLeft : arg == "right" ? .landscapeRight : .portrait
            case "wait":
                Thread.sleep(forTimeInterval: Double(arg) ?? 1)
            case "shot":
                let png = XCUIScreen.main.screenshot().pngRepresentation
                try? png.write(to: out.appendingPathComponent("\(arg).png"))
            case "tree":
                try? app.debugDescription.write(to: out.appendingPathComponent("\(arg).txt"), atomically: true, encoding: .utf8)
            default:
                log.append("  !! unknown step")
            }
        }
        try? log.joined(separator: "\n").write(to: out.appendingPathComponent("log.txt"), atomically: true, encoding: .utf8)
    }
}
