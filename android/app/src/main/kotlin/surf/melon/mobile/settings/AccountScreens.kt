package surf.melon.mobile.settings

import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.PersonRemove
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.core.tr

internal val emailKeyboard = KeyboardOptions(
    capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Email, imeAction = ImeAction.Go,
)

/** Melon Cloud sign-in: email, then the 6-digit code, then signed in. */
@Composable
internal fun AccountView(trailing: (@Composable () -> Unit)? = null) {
    val account = Melon.topic<AccountState>("account")
    var email by rememberSaveable { mutableStateOf("") }
    var code by rememberSaveable { mutableStateOf("") }
    val work = rememberWork()
    val pages = LocalPages.current
    val focus = remember { FocusRequester() }

    fun start() {
        if (!email.contains("@")) return
        work.run("account.start", params("email" to email))
    }
    fun verify(entered: String) {
        if (entered.length != 6) return
        work.run("account.verify", params("code" to entered), failed = { code = "" })
    }

    LaunchedEffect(account?.state) {
        // A used code must not sit in the field of the next sign-in, where typing the new one would change nothing.
        if (account?.state == "signedIn" || account?.state == "signedOut") code = ""
        if (account?.state == "awaitingCode" || account?.state == "signedOut") {
            delay(350)   // once the page has slid in
            runCatching { focus.requestFocus() }
        }
    }

    FormPage(tr("Account"), trailing = trailing) {
        if (account == null) return@FormPage
        when (account.state) {
            "signedIn" -> {
                Section(footer = tr("Spaces you choose to sync on your computer appear in the drawer. Private browsing is never synced.")) {
                    FormRow(tr("Signed in as"), value = account.email)
                }
                SyncSection()
                Section { ActionRow(tr("Sign Out"), danger = true, tag = "account-sign-out") { Melon.send("account.signOut") } }
                Section(footer = tr("Deletes your Melon account and everything synced with it, on every device.")) {
                    FormRow(tr("Delete Account…"), titleColor = destructive, chevron = true,
                        onClick = { pages.push(Page("delete") { DeleteAccountView(account.email) }) })
                }
            }
            "awaitingCode" -> {
                Section(tr("Enter the code"), tr("We sent a code to {email}.", "email" to account.email)) {
                    FieldRow(
                        code, tr("6-digit code"),
                        {
                            val digits = it.filter(Char::isDigit).take(6)
                            val complete = digits.length == 6 && digits != code
                            code = digits
                            if (complete) verify(digits)
                        },
                        Modifier.focusRequester(focus).testTag("account-code"),
                        options = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
                        style = MaterialTheme.typography.titleLarge.copy(fontFamily = FontFamily.Monospace, letterSpacing = 2.sp),
                    )
                }
                Section {
                    ActionRow(tr("Verify"), enabled = code.length == 6 && !work.busy, busy = work.busy, tag = "account-verify") { verify(code) }
                    ActionRow(tr("Use a Different Email")) { Melon.send("account.cancel"); code = "" }
                }
            }
            "signedOut" -> {
                Section(tr("Sign in to Melon"), if (deviceNoun() == "tablet") tr("We'll email you a sign-in code. Your synced Spaces, tabs and tools follow you to this tablet.") else tr("We'll email you a sign-in code. Your synced Spaces, tabs and tools follow you to this phone.")) {
                    FieldRow(email, tr("Email"), { email = it },
                        Modifier.focusRequester(focus).testTag("account-email").semantics { contentType = ContentType.EmailAddress },
                        options = emailKeyboard, actions = KeyboardActions(onGo = { start() }))
                }
                Section {
                    ActionRow(tr("Continue"), enabled = email.contains("@") && !work.busy, busy = work.busy, tag = "account-continue") { start() }
                }
            }
            else -> Section {
                TextRow(
                    tr("Melon Cloud isn't configured in this build, so synced Spaces aren't available. You can still pair a computer on your network."),
                    MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        (work.error ?: account.lastError)?.let { message -> Section { TextRow(message, destructive) } }
    }
}

/**
 * Deletes the Melon account: what goes, what stays, then the email typed to confirm, as Melon Cloud requires
 * (`DELETE /v1/account`).
 */
@Composable
private fun DeleteAccountView(email: String) {
    val pages = LocalPages.current
    val work = rememberWork()
    var typed by remember { mutableStateOf("") }
    var confirming by remember { mutableStateOf(false) }
    val matches = typed.trim().lowercase() == email.lowercase()

    FormPage(tr("Delete Account")) {
        Section(
            tr("What is deleted"),
            if (deviceNoun() == "tablet") tr("This can't be undone. Tabs on this tablet, your servers themselves and files on your computers stay as they are.") else tr("This can't be undone. Tabs on this phone, your servers themselves and files on your computers stay as they are."),
        ) {
            FormRow(tr("Your account and its sign-ins on every device"), icon = Icons.Outlined.PersonRemove)
            FormRow(tr("Synced Spaces, tabs, history, notes and passwords"), icon = Icons.Outlined.Sync)
            FormRow(tr("Your servers' addresses and device approvals"), icon = Icons.Outlined.Dns)
        }
        Section(tr("Type your email to confirm")) { FieldRow(typed, email, { typed = it }, options = emailKeyboard) }
        Section { ActionRow(tr("Delete Account"), danger = true, enabled = matches && !work.busy, busy = work.busy) { confirming = true } }
        work.error?.let { message -> Section { TextRow(message, destructive) } }
    }
    if (confirming) {
        ConfirmDialog(tr("Delete your Melon account?"), tr("Everything synced with {email} is deleted on every device.", "email" to email), tr("Delete Account"), { confirming = false }) {
            work.run("account.delete", params("email" to typed)) { pages.pop() }
        }
    }
}
