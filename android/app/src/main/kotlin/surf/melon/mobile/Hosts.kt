package surf.melon.mobile

import android.content.Context
import surf.melon.mobile.browser.installBrowserHost
import surf.melon.mobile.drawer.installDrawerHost
import surf.melon.mobile.notes.installNotesHost
import surf.melon.mobile.settings.installSettingsHost
import surf.melon.mobile.tools.agent.installAgentHost
import surf.melon.mobile.tools.files.installFilesHost
import surf.melon.mobile.tools.git.installGitHost
import surf.melon.mobile.tools.terminal.installTerminalHost
import surf.melon.mobile.ui.installUiHost

/** Each feature registers what Swift may ask of it, before the library starts. */
fun installHosts(context: Context) {
    installUiHost(context)
    installBrowserHost(context)
    installDrawerHost(context)
    installSettingsHost(context)
    installAgentHost(context)
    installTerminalHost(context)
    installFilesHost(context)
    installGitHost(context)
    installNotesHost(context)
}
