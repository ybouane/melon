package surf.melon.mobile.settings

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.BackHand
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.PhonelinkLock
import androidx.compose.material.icons.outlined.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.StateView
import surf.melon.mobile.core.tr
import surf.melon.mobile.core.trn

// Encrypted sync (docs/SYNC-E2E.md): getting the account key onto this device (first device, approval by another device,
// recovery key, reset), approving other devices, and a new recovery key.

/** The current step of getting the key, for the sheet and for Settings › Account. */
@Composable
internal fun SyncKeyFlow(leading: (@Composable () -> Unit)? = null) {
    val vault = Melon.topic<VaultState>("vault")
    FormPage(tr("Sync"), leading = leading) {
        when (vault?.state) {
            "newRecoveryKey" -> RecoveryKeyView(
                vault.words,
                tr("Your synced data is encrypted on your devices. If you ever lose them all, these 24 words are the only way back in."),
                tr("Turn On Sync"), "vault.finishSetup",
            )
            "waiting" -> ApprovePhoneView(vault)
            "changed" -> Centered {
                StateView(
                    "exclamationmark.arrow.triangle.2.circlepath", tr("Sync Was Reset"),
                    tr("Sync was set up again on another device. If that was you, continue with the new key. If it wasn't, change your email password and keep this off."),
                    actionTitle = tr("Use the New Key"),
                ) { Melon.send("vault.acceptNewKey") }
            }
            "checking", "off" -> Centered { StateView("lock", tr("Checking Sync…"), progress = true) }
            "ready" -> Centered { StateView("lock", tr("Sync Is On"), tr("Your Spaces and passwords sync end-to-end encrypted.")) }
            "failed" -> Centered {
                StateView("exclamationmark.triangle", tr("Couldn't Check Sync"), vault.message, actionTitle = tr("Try Again")) { Melon.send("vault.refresh") }
            }
        }
    }
}

/** A state inside a scrolling page: a fixed height rather than the page's. */
@Composable
private fun Centered(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxWidth().padding(top = 48.dp).size(420.dp)) { content() }
}

/** 24 numbered words in two columns. */
@Composable
private fun RecoveryWordsGrid(words: List<String>) {
    val half = (words.size + 1) / 2
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(22.dp)).background(cardColor()).padding(18.dp).testTag("recovery-words")
            .clearAndSetSemantics { contentDescription = words.mapIndexed { i, w -> "${i + 1}: $w" }.joinToString() },
        horizontalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        for (column in 0..1) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                for (i in column * half until minOf((column + 1) * half, words.size)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("${i + 1}", Modifier.width(24.dp), textAlign = TextAlign.End, style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(words[i], fontFamily = FontFamily.Monospace, maxLines = 1)
                    }
                }
            }
        }
    }
}

/** Shows a new recovery key; the button works only once the person says they saved it. */
@Composable
private fun ColumnScope.RecoveryKeyView(words: List<String>, intro: String, action: String, call: String, done: () -> Unit = {}) {
    var saved by remember { mutableStateOf(false) }
    val work = rememberWork()
    Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text(tr("Your Recovery Key"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
        Text(intro, color = MaterialTheme.colorScheme.onSurfaceVariant)
        RecoveryWordsGrid(words)
        Text(tr("Write them down or save them in a password manager. Melon can't show them again or recover them for you."),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(tr("I saved these words"), Modifier.weight(1f))
            Switch(saved, { saved = it }, Modifier.testTag("recovery-saved-toggle"))
        }
        work.error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = destructive) }
        Button({ work.run(call, done = done) }, Modifier.fillMaxWidth().testTag("recovery-continue"), enabled = saved && !work.busy) {
            Text(action)
            if (work.busy) CircularProgressIndicator(Modifier.padding(start = 8.dp).size(16.dp), strokeWidth = 2.dp)
        }
    }
}

/** A round icon that pulses while something is being waited for. */
@Composable
internal fun PulsingBadge(icon: ImageVector, pulse: Boolean = true) {
    val alpha = if (pulse) {
        rememberInfiniteTransition(label = "pulse").animateFloat(
            1f, 0.4f, infiniteRepeatable(tween(900), RepeatMode.Reverse), label = "alpha",
        ).value
    } else 1f
    Box(Modifier.size(92.dp).clip(CircleShape).background(cardColor()), contentAlignment = Alignment.Center) {
        Icon(icon, null, Modifier.size(44.dp).alpha(alpha), tint = MaterialTheme.colorScheme.primary)
    }
}

/** The codes two screens compare, large, in a card. */
@Composable
internal fun CodesCard(title: String, words: String, tag: String, extra: String? = null, uppercase: Boolean = false) {
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(26.dp)).background(cardColor()).padding(vertical = 20.dp, horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(title, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Row(
            Modifier.testTag(tag).clearAndSetSemantics { contentDescription = tr("Codes: {words}", "words" to words) },
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            for (word in words.split(" ").filter { it.isNotEmpty() }) {
                Text(if (uppercase) word.uppercase() else word, style = MaterialTheme.typography.titleLarge,
                    fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold)
            }
        }
        extra?.let {
            Text(it, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, maxLines = 2,
                textAlign = TextAlign.Center, color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f))
        }
    }
}

@Composable
private fun ApprovePhoneView(vault: VaultState) {
    val pages = LocalPages.current
    val noun = deviceNoun()
    Column(Modifier.fillMaxWidth().padding(top = 24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(20.dp)) {
        PulsingBadge(if (vault.declined) Icons.Outlined.BackHand else Icons.Outlined.PhonelinkLock, pulse = !vault.declined)
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(if (vault.declined) tr("Request Declined") else if (noun == "tablet") tr("Approve This Tablet") else tr("Approve This Phone"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
            Text(
                if (vault.declined) if (noun == "tablet") tr("Another device declined this tablet. Ask again, or use your recovery key.") else tr("Another device declined this phone. Ask again, or use your recovery key.")
                else if (noun == "tablet") tr("Open Melon on one of your other devices and approve this tablet there. Your synced data stays encrypted until you do.") else tr("Open Melon on one of your other devices and approve this phone there. Your synced data stays encrypted until you do."),
                textAlign = TextAlign.Center, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        CodesCard(tr("Check that it shows"), vault.codes.orEmpty(), "vault-words")
        if (vault.expiresAt != null && !vault.declined) {
            Text(tr("Asks again in {value}", "value" to countdown(vault.expiresAt)), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        vault.lastError?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = destructive, textAlign = TextAlign.Center) }
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            if (vault.declined) Button({ Melon.send("vault.askAgain") }, Modifier.fillMaxWidth()) { Text(tr("Ask Again")) }
            FilledTonalButton({ pages.push(Page("recovery") { RecoveryEntryView() }) }, Modifier.fillMaxWidth().testTag("vault-use-recovery")) {
                Text(tr("Use Recovery Key Instead"))
            }
            TextButton({ pages.push(Page("reset") { ResetSyncView() }) }) { Text(tr("Lost Everything? Reset Sync"), color = destructive) }
        }
    }
}

/** Typing the 24 words. */
@Composable
private fun RecoveryEntryView() {
    val pages = LocalPages.current
    var text by remember { mutableStateOf("") }
    val work = rememberWork()
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        delay(350)   // once the page has slid in
        runCatching { focus.requestFocus() }
    }
    FormPage(tr("Recovery Key")) {
        Section(tr("Recovery Key"), tr("Enter the 24 words in order. The first four letters of each word are enough.")) {
            FieldRow(
                text, "", { text = it }, Modifier.focusRequester(focus).testTag("recovery-entry"),
                options = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
                style = MaterialTheme.typography.bodyLarge.copy(fontFamily = FontFamily.Monospace), lines = 6,
            )
        }
        work.error?.let { message -> Section { TextRow(message, destructive) } }
        Section {
            ActionRow(tr("Unlock Sync"), enabled = !work.busy && text.isNotBlank(), busy = work.busy, tag = "recovery-unlock") {
                work.run("vault.useRecovery", params("words" to text)) { pages.pop() }
            }
        }
    }
}

/** Last resort: delete every synced record and key of the account. */
@Composable
private fun ResetSyncView() {
    val pages = LocalPages.current
    val account = Melon.topic<AccountState>("account")
    var email by remember { mutableStateOf("") }
    val work = rememberWork()
    val mine = account?.takeIf { it.state == "signedIn" }?.email
    FormPage(tr("Reset Sync")) {
        Section {
            TextRow(tr("Only do this if you no longer have any device with Melon signed in and you lost your recovery key."))
            TextRow(
                tr("Everything synced to your account is deleted: Spaces, tabs, history, extensions and passwords. Your devices keep their own copies and sync them again once they have the new key."),
                MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Section(footer = tr("Type {value} to confirm.", "value" to (mine ?: tr("your account's email")))) { FieldRow(email, tr("Your email"), { email = it }, options = emailKeyboard) }
        work.error?.let { message -> Section { TextRow(message, destructive) } }
        Section {
            ActionRow(tr("Reset Sync"), danger = true, busy = work.busy, enabled = !work.busy && email.trim().lowercase() == mine?.lowercase()) {
                work.run("vault.reset", params("email" to email)) { pages.pop() }
            }
        }
    }
}

/** "<name> wants to sync with your account": approve after comparing the codes. */
@Composable
internal fun DeviceApprovalView(request: ApprovalState) {
    val work = rememberWork()
    Column(Modifier.fillMaxWidth().padding(vertical = 8.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text(tr("{name} ({platform}) wants to sync with your account.", "name" to request.name, "platform" to request.platform), style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        CodesCard(tr("Approve only if it shows"), request.words, "approval-words")
        if (request.unsigned) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(Icons.Outlined.Warning, null, tint = statusAmber, modifier = Modifier.size(20.dp))
                Text(tr("This device runs an older Melon. Approve it only if you're sure it's yours, then update it."),
                    style = MaterialTheme.typography.bodySmall, color = statusAmber)
            }
        }
        Text(tr("Expires in {value}", "value" to countdown(request.expiresAt)), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        work.error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = destructive) }
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            FilledTonalButton(
                { work.run("vault.decline", params("id" to request.id)) }, Modifier.weight(1f).testTag("approval-decline"), enabled = !work.busy,
                colors = ButtonDefaults.filledTonalButtonColors(contentColor = destructive),
            ) { Text(tr("Decline")) }
            Button({ work.run("vault.approve", params("id" to request.id)) }, Modifier.weight(1f).testTag("approval-approve"), enabled = !work.busy) {
                Text(tr("Approve"))
            }
        }
    }
}

/** The account screen's sync section: state, pending approvals, the recovery key, deletions waiting. */
@Composable
internal fun SyncSection() {
    val pages = LocalPages.current
    val vault = Melon.topic<VaultState>("vault") ?: return
    if (vault.state == "off") return
    Section(
        tr("Sync"),
        if (vault.state == "ready") tr("Melon Cloud stores your synced data but can't read it. A new recovery key replaces the old one on all your devices.") else null,
    ) {
        if (vault.state == "ready") {
            FormRow(tr("End-to-end encrypted"), icon = Icons.Outlined.Lock)
            FormRow(tr("Create New Recovery Key"), chevron = true, tag = "new-recovery-key",
                onClick = { pages.push(Page("newKey") { NewRecoveryKeyView() }) })
        } else {
            FormRow(tr("Encrypted Sync"), value = vault.summary, chevron = true, tag = "encrypted-sync",
                onClick = { pages.push(Page("syncFlow") { SyncKeyFlow() }) })
        }
    }
    if (vault.heldDeletes > 0) {
        Section(trn(vault.heldDeletes, "{count} Item Deleted Elsewhere", "{count} Items Deleted Elsewhere"), tr("Many synced items were deleted at once. Keeping them puts them back on your other devices.")) {
            ActionRow(tr("Delete Them Here Too"), danger = true) { Melon.send("vault.heldDeletes", params("apply" to true)) }
            ActionRow(tr("Keep Them")) { Melon.send("vault.heldDeletes", params("apply" to false)) }
        }
    }
    if (vault.approvals.isNotEmpty()) {
        Section(tr("Devices Waiting for Approval")) {
            for (request in vault.approvals) {
                FormRow(request.name, value = request.platform, chevron = true, tag = "approval-${request.name}", onClick = {
                    pages.push(Page("approval-${request.id}") { ApprovalPage(request.id, request.name) })
                })
            }
        }
    }
}

@Composable
private fun ApprovalPage(id: String, name: String) {
    val pages = LocalPages.current
    val vault = Melon.topic<VaultState>("vault")
    val request = vault?.approvals?.firstOrNull { it.id == id }
    // Answered (here or on another device): back to the account.
    LaunchedEffect(vault != null && request == null) { if (vault != null && request == null) pages.pop() }
    FormPage(name) { request?.let { DeviceApprovalView(it) } }
}

/** "Create New Recovery Key": shows the new words; the old key stops working once the button is tapped. */
@Composable
private fun NewRecoveryKeyView() {
    val pages = LocalPages.current
    val vault = Melon.topic<VaultState>("vault")
    DisposableEffect(Unit) {
        Melon.send("vault.prepareRecovery")
        onDispose { Melon.send("vault.cancelRecovery") }
    }
    FormPage(tr("New Recovery Key")) {
        val words = vault?.pendingWords
        if (words != null) {
            RecoveryKeyView(words, tr("This replaces your current recovery key. The old words stop working."), tr("Use New Recovery Key"),
                "vault.commitRecovery") { pages.pop() }
        } else {
            Centered { StateView("lock", tr("Making a New Key…"), progress = true) }
        }
    }
}
