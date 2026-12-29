package surf.melon.mobile.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.background
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AddLink
import androidx.compose.material.icons.outlined.CheckBoxOutlineBlank
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Laptop
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.material3.LocalContentColor
import surf.melon.mobile.app.closeSheet
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.SpaceBackground
import surf.melon.mobile.ui.SpaceIcon
import surf.melon.mobile.ui.StateView
import surf.melon.mobile.ui.text
import surf.melon.mobile.core.tr

/**
 * One synced Space's settings: what it is, where it runs, how this phone is connected to it, and who may open it.
 * App-wide things (account, servers, browsing, privacy) stay in Settings.
 */
@Composable
internal fun SpaceSettingsView(spaceId: String) {
    val space = Melon.topic<SpaceSettingsState>("spaceSettings", params("spaceId" to spaceId))
    val pages = LocalPages.current
    FormPage(tr("Space Settings"), trailing = { BarButton(tr("Done"), ::closeSheet) }) {
        if (space == null) return@FormPage
        if (!space.exists) {
            Box(Modifier.fillMaxWidth().size(420.dp)) {
                StateView("", tr("Space Not Synced"), tr("This Space is no longer synced to this phone."))
            }
            return@FormPage
        }
        // The Space as its owner set it up: a swatch of its own surface, with its ink, as its window looks on the Mac.
        Section(footer = space.identityFooter) {
            Divided {
                Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    space.theme?.let { theme ->
                        SpaceBackground(theme, Modifier.size(48.dp).clip(RoundedCornerShape(14.dp))) {
                            CompositionLocalProvider(LocalContentColor provides theme.text) {
                                Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                                    SpaceIcon(space.icon, space.image, space.name, size = 24.dp)
                                }
                            }
                        }
                    }
                    Column {
                        Text(space.name, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
                        Text(space.placeTitle, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
        Section(tr("Location"), space.locationFooter) {
            FormRow(tr("Kind"), value = space.kindTitle, icon = when (space.kindSymbol) {
                "square.dashed" -> Icons.Outlined.CheckBoxOutlineBlank
                "server.rack" -> Icons.Outlined.Dns
                else -> Icons.Outlined.Laptop
            })
            space.runsOn?.let { runsOn ->
                FormRow(tr("Runs On"), icon = if (space.runsOnServer) Icons.Outlined.Dns else Icons.Outlined.DesktopWindows, longTrailing = true, trailing = {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        space.runsOnDot?.let {
                            Box(Modifier.size(7.dp).background(statusColor(it) ?: MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.45f), CircleShape))
                        }
                        Text(runsOn, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                })
            }
            space.folder?.let {
                FormRow(tr("Folder"), icon = Icons.Outlined.Folder, longTrailing = true, trailing = {
                    Text(it, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, maxLines = 1,
                        overflow = TextOverflow.MiddleEllipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
                })
            }
            space.sshHost?.let { FormRow(tr("SSH Host"), value = it, icon = Icons.Outlined.Terminal) }
            space.setUpFrom?.let { FormRow(tr("Set Up From"), value = it, icon = Icons.Outlined.Laptop) }
        }
        space.connection?.let { connection ->
            Section(tr("Connection"), connection.footer) {
                FormRow(tr("Status"), longTrailing = true, trailing = { ConnectionStatusLabel(connection.status) })
                connection.routeSummary?.let { route ->
                    FormRow(tr("Route"), below = { Text(route, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) })
                }
                connection.offline?.let { TextRow(it, MaterialTheme.colorScheme.onSurfaceVariant) }
                connection.connectTitle?.let {
                    ActionRow(it, icon = Icons.Outlined.Refresh, tag = "space-reconnect") {
                        Melon.send("spaceSettings.reconnect", params("spaceId" to spaceId))
                    }
                }
                connection.serverId?.let { id ->
                    ActionRow(tr("Server Details"), icon = Icons.Outlined.Info, chevron = true) { pages.push(Page("server-$id") { ServerDetailView(id) }) }
                }
            }
        }
        space.access?.let { access ->
            Section(tr("Access"), access.footer) {
                // A computer's folder is shared only by that computer: from here it can be switched off, not on.
                ToggleRow(tr("Available on All My Devices"), access.on, icon = Icons.Outlined.Devices, enabled = access.enabled, tag = "space-available") {
                    Melon.send("spaceSettings.available", params("spaceId" to spaceId, "on" to it))
                }
            }
        }
        Section(tr("Sync"), space.syncFooter) {
            if (space.detached) FormRow(tr("No longer synced — kept as a copy"), icon = Icons.Outlined.AddLink)
            else FormRow(tr("Synced"), value = space.sync, icon = Icons.Outlined.Sync)
        }
    }
}
