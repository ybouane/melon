import AppKit

/// Test hook: `MELON_TEST_KEYS="wait:12;type:Paris;key:36;wait:2;shot"` types into the key window through the app's own
/// event queue (`NSApp.postEvent`), so the keys take the path a person's would (local monitors, the first responder,
/// Chromium's key handling) without the Accessibility permission an outside event poster needs. `shot` asks for the
/// USR1 window capture (`MELON_SHOT_PATH`). Debug aid only: nothing happens without the variable.
@MainActor
enum TestKeys {
    static func startIfAsked() {
        guard let script = ProcessInfo.processInfo.environment["MELON_TEST_KEYS"], !script.isEmpty else { return }
        let steps = script.split(separator: ";").map(String.init)
        Task { @MainActor in
            for step in steps {
                let (cmd, arg) = step.firstIndex(of: ":").map { (String(step[..<$0]), String(step[step.index(after: $0)...])) } ?? (step, "")
                switch cmd {
                case "wait": try? await Task.sleep(for: .milliseconds(Int((Double(arg) ?? 1) * 1000)))
                case "type":
                    for ch in arg { post(keyCode: 0, chars: String(ch)); try? await Task.sleep(for: .milliseconds(40)) }
                case "key": post(keyCode: UInt16(arg) ?? 36, chars: arg == "36" || arg == "76" ? "\r" : arg == "53" ? "\u{1b}" : arg == "48" ? "\t" : "")
                case "shot": kill(getpid(), SIGUSR1)
                case "state": note(arg)
                case "quit": NSLog("[Melon] test keys: quit"); NSApp.terminate(nil)
                case "close":   // the window's close button, as a person would
                    NSLog("[Melon] test keys: close, windows=%@", NSApp.windows.map { "\(type(of: $0)) visible=\($0.isVisible)" }.joined(separator: ", "))
                    (NSApp.mainWindow ?? NSApp.windows.first { $0.isVisible })?.performClose(nil)
                case "activate":
                    NSApp.activate(ignoringOtherApps: true)
                    (NSApp.mainWindow ?? NSApp.windows.first { $0.isVisible })?.makeKeyAndOrderFront(nil)
                default: break
                }
                try? await Task.sleep(for: .milliseconds(60))
            }
        }
    }

    /// `state:<label>` appends the key window's first responder and the visible windows to `MELON_TEST_KEYS_LOG`.
    private static func note(_ label: String) {
        guard let path = ProcessInfo.processInfo.environment["MELON_TEST_KEYS_LOG"] else { return }
        let fr = NSApp.keyWindow?.firstResponder.map { String(describing: type(of: $0)) } ?? "nil"
        let wins = NSApp.windows.filter(\.isVisible).map { String(describing: type(of: $0)) }.joined(separator: ",")
        let line = "\(label): firstResponder=\(fr) windows=\(wins)\n"
        if let h = FileHandle(forWritingAtPath: path) { h.seekToEndOfFile(); h.write(Data(line.utf8)); try? h.close() }
        else { FileManager.default.createFile(atPath: path, contents: Data(line.utf8)) }
    }

    private static func post(keyCode: UInt16, chars: String) {
        guard let w = NSApp.keyWindow ?? NSApp.mainWindow else { return }
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            guard let e = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                           windowNumber: w.windowNumber, context: nil, characters: chars,
                                           charactersIgnoringModifiers: chars, isARepeat: false, keyCode: keyCode) else { continue }
            NSApp.postEvent(e, atStart: false)
        }
    }
}
