package surf.melon.mobile.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.GppMaybe
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Lan
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material.icons.outlined.Wifi
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.OutlinedTextField
import surf.melon.mobile.core.tr

/** `RouteText.symbol`'s SF Symbols. */
private fun routeIcon(symbol: String): ImageVector = when (symbol) {
    "wifi" -> Icons.Outlined.Wifi
    "point.3.connected.trianglepath.dotted" -> Icons.Outlined.Hub
    "network" -> Icons.Outlined.Lan
    else -> Icons.Outlined.Language
}

internal val urlKeyboard = KeyboardOptions(
    capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go,
)

/** One server: its identity, status, addresses, the key-changed / pair-again warnings, and its actions. */
@Composable
internal fun ServerDetailView(serverId: String) {
    val server = Melon.topic<ServerState>("server", params("id" to serverId))
    val pages = LocalPages.current
    var confirmForget by remember { mutableStateOf(false) }

    FormPage(server?.name ?: tr("Server")) {
        if (server == null) return@FormPage
        if (!server.exists) {
            Column(Modifier.fillMaxWidth().padding(top = 80.dp), horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(Icons.Outlined.DesktopWindows, null, Modifier.size(52.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(tr("Server Forgotten"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
            }
            return@FormPage
        }
        if (server.keyChanged) {
            NoticeCard(
                Icons.Filled.GppMaybe, warningOrange, tr("Server Identity Changed"),
                tr("{name} answered with a different identity key than the one this phone paired with. The server may have been reinstalled, or something may be impersonating it. Melon stopped connecting to it. Check the server, then pair again with a new code.", "name" to server.name),
                Modifier.testTag("key-changed-warning"),
            )
        } else if (server.needsPairing) {
            NoticeCard(
                Icons.Outlined.QrCodeScanner, MaterialTheme.colorScheme.primary, tr("Pair Again"),
                tr("{name} was paired by an older version of Melon. Create a new pairing code on it and scan it with this phone.", "name" to server.name),
            )
        }
        Section {
            server.status?.let { status -> FormRow(tr("Status"), longTrailing = true, trailing = { ConnectionStatusLabel(status) }) }
            server.routeSummary?.let { route ->
                FormRow(tr("Route"), tag = "server-active-route", below = {
                    Text(route, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                })
            }
            server.fingerprint?.let { fingerprint ->
                FormRow(tr("Identity"), below = {
                    SelectionContainer {
                        Text(fingerprint, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                })
            }
            server.offline?.let { TextRow(it, MaterialTheme.colorScheme.onSurfaceVariant) }
        }
        if (server.routes.isNotEmpty()) {
            Section(
                tr("Routes"),
                tr("The phone uses the best route that answers and moves to a better one when it becomes reachable, such as when you get home. Every route is end-to-end encrypted and checked against the server's identity."),
            ) {
                for (route in server.routes) Divided {
                    Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Icon(routeIcon(route.symbol), null, Modifier.padding(end = 14.dp).size(22.dp),
                            tint = if (route.stateKind == "active") MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
                        Column(Modifier.weight(1f)) {
                            Text(route.name)
                            Text(route.detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                        }
                        Text(
                            route.state, Modifier.padding(start = 8.dp).weight(0.55f), style = MaterialTheme.typography.bodySmall,
                            textAlign = TextAlign.End, maxLines = 2, overflow = TextOverflow.Ellipsis,
                            color = when (route.stateKind) {
                                "active" -> statusGreen
                                "reachable" -> MaterialTheme.colorScheme.onSurfaceVariant
                                else -> MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f)
                            },
                        )
                    }
                }
            }
        } else if (server.addresses.isNotEmpty()) {
            Section(tr("Addresses")) {
                for (address in server.addresses) FormRow(address.url, subtitle = address.source, icon = routeIcon(address.symbol),
                    iconTint = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        val pairAgain = server.keyChanged || server.needsPairing
        Section(footer = if (pairAgain) null else tr("If the server moved (a new network, a new tunnel), scan its pairing code again or paste its address. This doesn't pair the phone again.")) {
            if (pairAgain) {
                ActionRow(tr("Pair Again"), icon = Icons.Outlined.QrCodeScanner, chevron = true) { pages.push(Page("pair") { PairView(null, embedded = true) }) }
            } else {
                ActionRow(tr("Update Server Address"), icon = Icons.Outlined.Sync, tag = "server-update-address", chevron = true) {
                    pages.push(Page("address") { UpdateAddressView(serverId, server.name) })
                }
                ActionRow(tr("Reconnect"), icon = Icons.Outlined.Refresh, tag = "server-reconnect") { Melon.send("server.reconnect") }
            }
        }
        Section(footer = tr("This phone stays authorized on the server until it is removed there.")) {
            ActionRow(tr("Forget Server"), danger = true, tag = "server-forget") { confirmForget = true }
        }
    }
    if (confirmForget) {
        ConfirmDialog(tr("Forget {value}?", "value" to (server?.name ?: tr("this server"))), tr("Its Spaces stop opening on this phone until you pair again."), tr("Forget"),
            { confirmForget = false }) {
            Melon.send("server.forget", params("id" to serverId))
            pages.pop()
        }
    }
}

@Composable
internal fun NoticeCard(symbol: ImageVector, tint: Color, title: String, message: String, modifier: Modifier = Modifier) {
    Row(
        modifier.padding(top = 16.dp).fillMaxWidth().clip(RoundedCornerShape(22.dp)).background(tint.copy(alpha = 0.18f))
            .semantics(mergeDescendants = true) {}.padding(18.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(symbol, null, Modifier.size(26.dp), tint = tint)
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            Text(message, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/**
 * "Update server address": a pairing link or a `wss://` address for an already-paired server, scanned or pasted. The
 * phone keeps its pairing; only the way to reach the server changes.
 */
@Composable
private fun UpdateAddressView(serverId: String, serverName: String) {
    val pages = LocalPages.current
    val work = rememberWork()
    val scope = rememberCoroutineScope()
    var text by remember { mutableStateOf("") }
    var scanning by remember { mutableStateOf(false) }
    var cameraError by remember { mutableStateOf<String?>(null) }

    fun save(address: String) {
        if (address.isBlank() || work.busy) return
        scope.launch {
            LocalNetwork.ensureFor(address)
            work.run("server.updateAddress", params("id" to serverId, "text" to address)) { pages.pop() }
        }
    }

    FormPage(tr("Server Address")) {
        Column(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp)) {
            if (scanning) {
                QrScanner(
                    Modifier.padding(horizontal = 4.dp).fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(28.dp)),
                    denied = { scanning = false; cameraError = tr("Allow camera access in Settings to scan, or paste the address.") },
                ) { code ->
                    scope.launch {
                        if (Melon.call<Boolean>("pair.looksLikeLink", params("text" to code))) {
                            text = code
                            scanning = false
                            save(code)
                        }
                    }
                }
            }
            Text(
                tr("Paste the server's pairing link or its address (wss://…). The phone keeps its pairing; only the way to reach {serverName} changes.", "serverName" to serverName),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center,
            )
            OutlinedTextField(
                text, { text = it }, Modifier.fillMaxWidth().testTag("server-address-field"), placeholder = { Text(tr("melon://pair… or wss://…")) },
                singleLine = true, keyboardOptions = urlKeyboard, keyboardActions = KeyboardActions(onGo = { save(text) }),
                shape = RoundedCornerShape(50),
            )
            (work.error ?: cameraError)?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = destructive, textAlign = TextAlign.Center) }
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                FilledTonalButton({ cameraError = null; scanning = !scanning }) {
                    Icon(Icons.Outlined.QrCodeScanner, null, Modifier.padding(end = 6.dp).size(18.dp))
                    Text(if (scanning) tr("Stop Scanning") else tr("Scan Code"))
                }
                Button({ save(text) }, enabled = text.isNotBlank() && !work.busy) {
                    if (work.busy) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp) else Text(tr("Update"))
                }
            }
        }
    }
}
