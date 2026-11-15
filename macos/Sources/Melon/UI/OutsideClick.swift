import AppKit
import SwiftUI

/// Ends an in-place edit (a tab or folder name) when the user clicks anywhere outside the field: another row, the
/// sidebar's empty space, a page, another window. Clicks that don't take keyboard focus never blur the field on their
/// own, so focus alone can't be relied on. The click itself still goes through.
struct EndEditingOnOutsideClick: ViewModifier {
    let active: Bool
    let end: () -> Void
    @State private var monitor: Any?

    func body(content: Content) -> some View {
        content
            .onAppear { sync() }
            .onChange(of: active) { _ in sync() }
            .onDisappear { remove() }
    }

    private func sync() { active ? install() : remove() }

    private func install() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { event in
            if !Self.isInsideEditor(event) { DispatchQueue.main.async { end() } }
            return event
        }
    }

    private func remove() {
        if let m = monitor { NSEvent.removeMonitor(m) }
        monitor = nil
    }

    /// True when the click lands on the field being edited (its field editor, or the text field that owns it).
    static func isInsideEditor(_ event: NSEvent) -> Bool {
        guard let window = event.window, let editor = window.firstResponder as? NSTextView, editor.isFieldEditor,
              let content = window.contentView,
              let hit = content.hitTest(content.convert(event.locationInWindow, from: nil)) else { return false }
        if hit === editor || hit.isDescendant(of: editor) { return true }
        if let field = editor.delegate as? NSView, hit === field || hit.isDescendant(of: field) { return true }
        return false
    }
}

extension View {
    func endEditingOnOutsideClick(_ active: Bool, end: @escaping () -> Void) -> some View {
        modifier(EndEditingOnOutsideClick(active: active, end: end))
    }
}
