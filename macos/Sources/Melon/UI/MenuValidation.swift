import AppKit

/// Greys out menu commands that would do nothing right now (Back with no history, Print on an empty tab…), as Chrome
/// and Safari do. Keys still go through the Shortcuts monitor; this only affects how the menu reads and clicks.
extension MainWindowController: NSMenuItemValidation {
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        let tab = browser.activeTab
        let isWebPage = tab != nil && tab?.kind != .tool && !(browser.activeURLString ?? "").isEmpty
        let isRealSite: Bool = {
            guard isWebPage, let u = browser.activeURLString else { return false }
            return !u.hasPrefix("melon:") && !u.hasPrefix("chrome:") && !u.hasPrefix("view-source:")
        }()
        switch item.action {
        case #selector(goBackCommand(_:)):         return tab?.canGoBack == true
        case #selector(goForwardCommand(_:)):      return tab?.canGoForward == true
        case #selector(stopLoadingCommand(_:)):    return tab?.isLoading == true
        case #selector(reopenClosedTabCommand(_:)): return browser.canReopenClosedTab
        case #selector(togglePinCommand(_:)):      return tab != nil && !isPrivate
        case #selector(reloadCommand(_:)), #selector(forceReloadCommand(_:)),
             #selector(printCommand(_:)):
            return isWebPage
        case #selector(viewSourceCommand(_:)), #selector(readerModeCommand(_:)),
             #selector(translatePageCommand(_:)), #selector(installAppCommand(_:)):
            return isRealSite
        case #selector(toggleDevToolsCommand(_:)), #selector(copyURLCommand(_:)),
             #selector(zoomInCommand(_:)), #selector(zoomOutCommand(_:)), #selector(zoomResetCommand(_:)):
            return tab != nil
        case #selector(findNextCommand(_:)), #selector(findPrevCommand(_:)):
            return tab != nil
        case #selector(nextSpaceCommand(_:)), #selector(previousSpaceCommand(_:)):
            return !isPrivate && model.spaces.count > 1
        case #selector(goToSpaceNumberCommand(_:)):
            return !isPrivate && (item.tag == 9 ? model.spaces.count > 1 : model.spaces.count >= item.tag)
        default: return true
        }
    }
}
