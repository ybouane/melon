package surf.melon.mobile.settings

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.HelpOutline
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.outlined.HourglassTop
import androidx.compose.material.icons.outlined.PhotoCamera
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import surf.melon.mobile.app.closeSheet
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.OutlinedTextField
import surf.melon.mobile.core.tr

/** Which pairing screen is current: a page sliding out mustn't end the pairing of the one that replaced it. */
private var pairScreens = 0

/**
 * Pair with a Melon Server from a `melon://pair?v=2&…` link: scanned (QR), pasted, or opened from another app. The link's
 * identity is verified, the phone connects with its invitation, and (unless it was pre-approved) waits while another
 * device approves it, showing the phone's short fingerprint so both screens can be compared.
 */
@Composable
internal fun PairView(initialLink: String?, embedded: Boolean) {
    val state = Melon.topic<PairState>("pair")
    val pages = LocalPages.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    DisposableEffect(initialLink) {
        val screen = ++pairScreens
        Melon.send("pair.open", params("link" to initialLink))
        onDispose {
            // Rotating or resizing rebuilds the screen; only leaving it stops the pairing.
            if (screen == pairScreens && (context as? ComponentActivity)?.isChangingConfigurations != true) Melon.send("pair.close")
        }
    }

    /** Android 17 asks before reaching a computer on the local network. */
    fun submit(link: String) = scope.launch {
        LocalNetwork.ensureFor(link)
        Melon.send("pair.submit", params("link" to link))
    }
    fun close() {
        Melon.send("pair.done")
        if (embedded) pages.pop() else closeSheet()
    }

    FormPage(tr("Pair a Server"), leading = if (embedded) null else ({ BarButton(tr("Cancel")) { Melon.send("pair.close"); closeSheet() } })) {
        when (state?.phase) {
            "scanning" -> ScanPair(::submit)
            "confirm" -> {
                PairMessage(
                    Icons.AutoMirrored.Outlined.HelpOutline, tr("Pair with {value}?", "value" to (state.serverName ?: tr("this server"))),
                    tr("Something asked Melon to open this pairing link. Pair only with your own computer, and only if you just asked for the link.") +
                        if (state.addresses.isEmpty()) "" else "\n\n" + state.addresses.joinToString("\n"),
                ) {
                    Button({ submit(state.link.orEmpty()) }, Modifier.testTag("pair-accept")) { Text(tr("Pair")) }
                    FilledTonalButton(::close, Modifier.testTag("pair-decline")) { Text(tr("Don’t Pair")) }
                }
            }
            "connecting" -> PairMessage(null, tr("Connecting…"), tr("Checking {value}'s identity.", "value" to (state.serverName ?: tr("the server")))) {}
            "waiting" -> PairingWait(state)
            "paired" -> PairMessage(Icons.Filled.CheckCircle, tr("Paired"), tr("This phone can now open {serverName}'s Spaces.", "serverName" to state.serverName)) {
                Button(::close, Modifier.testTag("pair-done")) { Text(tr("Done")) }
            }
            "failed" -> PairMessage(Icons.Outlined.Warning, tr("Couldn't Pair"), state.message.orEmpty()) {
                FilledTonalButton({ Melon.send("pair.retry") }, Modifier.testTag("pair-retry")) { Text(tr("Try Again")) }
            }
        }
    }
}

@Composable
private fun PairMessage(icon: ImageVector?, title: String, message: String, buttons: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(top = 72.dp, start = 16.dp, end = 16.dp).testTag("pair-message"),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (icon == null) CircularProgressIndicator(Modifier.size(40.dp))
        else Icon(icon, null, Modifier.size(52.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
        Text(message, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        buttons()
    }
}

@Composable
private fun ScanPair(submit: (String) -> Unit) {
    var link by rememberSaveable { mutableStateOf("") }
    var cameraDenied by remember { mutableStateOf(false) }
    var looksLikeLink by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun check(text: String) {
        link = text
        scope.launch { looksLikeLink = text.isNotBlank() && Melon.call<Boolean>("pair.looksLikeLink", params("text" to text)) }
    }

    Column(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp)) {
        val frame = Modifier.widthIn(max = 420.dp).fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(28.dp))
        if (cameraDenied) {
            Column(frame.padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically)) {
                Icon(Icons.Outlined.PhotoCamera, null, Modifier.size(48.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(tr("Camera Access Needed"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
                Text(tr("Allow camera access in Settings to scan, or paste the link below."), textAlign = TextAlign.Center,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else {
            Box(frame) {
                QrScanner(Modifier.fillMaxWidth().aspectRatio(1f).drawWithContent {
                    drawContent()
                    val inset = 36.dp.toPx()
                    drawRoundRect(
                        Color.White.copy(alpha = 0.85f), Offset(inset, inset), Size(size.width - inset * 2, size.height - inset * 2),
                        CornerRadius(28.dp.toPx()),
                        style = Stroke(3.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(26.dp.toPx(), 14.dp.toPx()))),
                    )
                }, denied = { cameraDenied = true }) { code ->
                    if (code.lowercase().startsWith("melon-pair://")) submit(code)
                    else scope.launch { if (Melon.call<Boolean>("pair.looksLikeLink", params("text" to code))) submit(code) }
                }
            }
        }
        Text(
            tr("In Melon on your computer, open Settings › Devices › Pair a Device and point the camera at the code."),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center,
            modifier = Modifier.padding(horizontal = 12.dp),
        )
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedTextField(
                link, ::check, Modifier.weight(1f).testTag("pair-link-field"), placeholder = { Text(tr("Or paste a melon://pair link")) },
                singleLine = true, keyboardOptions = urlKeyboard, keyboardActions = KeyboardActions(onGo = { submit(link) }),
                shape = RoundedCornerShape(50),
            )
            Button({ submit(link) }, Modifier.testTag("pair-submit"), enabled = looksLikeLink) { Text(tr("Pair")) }
        }
    }
}

/** "Waiting for approval on another device": the phone's short fingerprint words, to compare with the approval prompt. */
@Composable
private fun PairingWait(state: PairState) {
    Column(Modifier.fillMaxWidth().padding(top = 32.dp).testTag("pair-waiting"), horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(20.dp)) {
        PulsingBadge(Icons.Outlined.HourglassTop)
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(tr("Waiting for Approval"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
            Text(
                state.serverName?.let { tr("Approve this phone in Melon on another device that already has access to {name}.", "name" to it) } ?: tr("Approve this phone in Melon on another device that already has access."),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center,
            )
        }
        CodesCard(tr("Check that it shows"), state.words.orEmpty(), "pair-fingerprint-words", extra = state.fingerprint, uppercase = true)
        state.expiresAt?.let {
            Text(tr("The code expires in {value}", "value" to countdown(it)), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        FilledTonalButton({ Melon.send("pair.cancel") }, Modifier.testTag("pair-cancel")) { Text(tr("Cancel")) }
    }
}
