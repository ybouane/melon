import AppKit

/// "Install as app": the install pipeline (manifest fetch, installability, icon + registry storage, scope
/// matching, uninstall) is Chrome's web-app system in the engine. The shell supplies the confirmation card,
/// the installed-apps menu and launching (an app opens its start URL in its Space).
@MainActor
final class WebAppsController: NSObject, NSMenuDelegate {
    static let shared = WebAppsController()
    private var hostView: (() -> TabHostView?)?
    private weak var card: PromptCard?
    private var model: (() -> BrowserModel?)?
    private var activeSpace: (() -> String?)?

    func install(hostView: @escaping () -> TabHostView?, model: @escaping () -> BrowserModel?, activeSpace: @escaping () -> String?) {
        self.hostView = hostView; self.model = model; self.activeSpace = activeSpace
    }

    private func profileId(_ m: BrowserModel, spaceId: String?) -> String {
        spaceId.flatMap { SpaceProfiles.map[$0] } ?? spaceId ?? "default"
    }

    /// Install the active tab's site as an app.
    func installActiveTab() {
        guard let m = model?(), let engine = EngineBridge.shared.engine, let id = m.activeTabId,
              let tab = m.host(for: id), m.info(id)?.kind == .web, engine.installWebApp != nil else { NSSound.beep(); return }
        let host = hostView?()
        engine.installWebApp?(inTab: tab.view, prompt: { [weak self] name, url, png, decide in
            DispatchQueue.main.async {
                guard let host else { decide(false); return }
                self?.card?.dismissCard()
                let c = PromptCard(promptId: "webapp", symbol: "square.and.arrow.down.fill", title: t("Install {name}?", ["name": name]),
                                   lines: [URL(string: url)?.host ?? url,
                                           t("It will be added to Web Apps in this Space and open in its own tab.")],
                                   icon: png.flatMap { NSImage(data: $0) }, primary: t("Install"), secondary: t("Cancel")) { action, _ in
                    decide(action == "accept")
                }
                host.showCard(c); self?.card = c
            }
        }, completion: { appId, error in
            DispatchQueue.main.async {
                if appId != nil { A11y.announce(t("App installed")) }
                else if let error, error != "cancelled" {
                    let a = NSAlert(); a.messageText = t("Couldn't install app"); a.informativeText = error; a.runModal()
                }
            }
        })
    }

    // MARK: Web Apps menu (File > Web Apps ▸)
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        guard let m = model?(), let engine = EngineBridge.shared.engine, engine.webApps != nil else { return }
        let pid = profileId(m, spaceId: activeSpace?())
        let apps = engine.webApps?(forProfileId: pid) ?? []
        if apps.isEmpty {
            let e = NSMenuItem(title: t("No apps installed in this Space"), action: nil, keyEquivalent: ""); e.isEnabled = false
            menu.addItem(e)
        }
        for app in apps {
            guard let name = app["name"] as? String, let appId = app["id"] as? String else { continue }
            let item = NSMenuItem(title: name, action: nil, keyEquivalent: "")
            let sub = NSMenu(title: name)
            let open = NSMenuItem(title: t("Open"), action: #selector(openApp(_:)), keyEquivalent: ""); open.target = self
            open.representedObject = app["startURL"]
            let rm = NSMenuItem(title: t("Uninstall"), action: #selector(uninstallApp(_:)), keyEquivalent: ""); rm.target = self
            rm.representedObject = [appId, pid]
            sub.addItem(open); sub.addItem(rm); item.submenu = sub
            menu.addItem(item)
        }
    }

    @objc private func openApp(_ sender: NSMenuItem) {
        guard let s = sender.representedObject as? String, let u = URL(string: s) else { return }
        _ = model?()?.newTab(url: u)
    }
    @objc private func uninstallApp(_ sender: NSMenuItem) {
        guard let a = sender.representedObject as? [String], a.count == 2 else { return }
        EngineBridge.shared.engine?.uninstallWebApp?(a[0], profileId: a[1]) { _ in }
    }
}
