package surf.melon.mobile.settings

import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlin.coroutines.resume
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.ui.OutlinedTextField
import surf.melon.mobile.ui.StateView
import surf.melon.mobile.core.tr

/** Passwords synced from your other devices (read-only here). */
@Composable
internal fun PasswordsView() {
    val all = Melon.topic<List<PasswordState>>("passwords")
    val pages = LocalPages.current
    var query by remember { mutableStateOf("") }
    val q = query.trim().lowercase()
    val shown = all.orEmpty().filter { q.isEmpty() || it.site.lowercase().contains(q) || it.username.lowercase().contains(q) }

    FormPage(tr("Passwords")) {
        OutlinedTextField(
            query, { query = it }, Modifier.fillMaxWidth().padding(top = 4.dp), placeholder = { Text(tr("Search Passwords")) },
            leadingIcon = { Icon(Icons.Outlined.Search, null) }, singleLine = true, shape = CircleShape,
        )
        when {
            all == null -> {}
            all.isEmpty() -> Box(Modifier.fillMaxWidth().size(360.dp)) {
                StateView("key", tr("No Passwords"), tr("Passwords you save in Melon on your computer appear here."))
            }
            shown.isEmpty() -> Box(Modifier.fillMaxWidth().size(360.dp)) {
                StateView("magnifyingglass", tr("No Results for “{query}”", "query" to query), tr("Check the spelling or try a new search."))
            }
            else -> Section {
                for (p in shown) {
                    FormRow(p.site, subtitle = p.username.ifEmpty { tr("No username") }, chevron = true,
                        onClick = { pages.push(Page("password-${p.id}") { PasswordDetailView(p) }) })
                }
            }
        }
    }
}

@Composable
private fun PasswordDetailView(entry: PasswordState) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var revealed by remember { mutableStateOf<String?>(null) }
    var copied by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { revealed = null }

    /** The password, after the screen lock. */
    suspend fun unlock(): String? {
        error = null
        return when (val lock = authenticate(tr("See the password for {site}", "site" to entry.site))) {
            Unlock.Yes -> Melon.call<SecretState>("vault.password", params("id" to entry.id)).password
            Unlock.NoLock -> { error = if (context.resources.configuration.smallestScreenWidthDp >= 600) tr("Set a screen lock on this tablet to see saved passwords.") else tr("Set a screen lock on this phone to see saved passwords."); null }
            Unlock.No -> null
        }
    }
    fun copy(value: String, what: String) {
        SecretClipboard.copy(context, value)
        copied = what
        Melon.send("vault.copied")
    }

    FormPage(entry.site) {
        Section {
            FormRow(tr("Website"), value = entry.site)
            FormRow(tr("Username"), longTrailing = true, trailing = { SelectionContainer { Text(entry.username.ifEmpty { "—" }, color = MaterialTheme.colorScheme.onSurfaceVariant) } })
            FormRow(tr("Password"), longTrailing = true, trailing = {
                SelectionContainer {
                    Text(revealed ?: "••••••••", color = MaterialTheme.colorScheme.onSurfaceVariant,
                        fontFamily = if (revealed == null) null else FontFamily.Monospace)
                }
            })
        }
        Section {
            ActionRow(if (revealed == null) tr("Show Password") else tr("Hide Password"), tag = "password-show") {
                if (revealed != null) revealed = null else scope.launch { revealed = unlock() }
            }
            if (entry.username.isNotEmpty()) ActionRow(tr("Copy Username")) { copy(entry.username, tr("Username")) }
            ActionRow(tr("Copy Password"), tag = "password-copy") { scope.launch { unlock()?.let { copy(it, tr("Password")) } } }
        }
        copied?.let { Footer("$it copied.") }
        error?.let { Footer(it, destructive) }
    }
}

private enum class Unlock { Yes, No, NoLock }

/** Fingerprint or face, or the screen lock (iOS's Face ID or passcode). */
private suspend fun authenticate(reason: String): Unlock {
    val activity = Host.activity as? FragmentActivity ?: return Unlock.No
    val allowed = BIOMETRIC_WEAK or DEVICE_CREDENTIAL
    if (BiometricManager.from(activity).canAuthenticate(allowed) != BiometricManager.BIOMETRIC_SUCCESS) return Unlock.NoLock
    return suspendCancellableCoroutine { done ->
        val prompt = BiometricPrompt(activity, activity.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) { if (done.isActive) done.resume(Unlock.Yes) }
            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) { if (done.isActive) done.resume(Unlock.No) }
        })
        done.invokeOnCancellation { prompt.cancelAuthentication() }
        prompt.authenticate(BiometricPrompt.PromptInfo.Builder().setTitle("Melon").setSubtitle(reason).setAllowedAuthenticators(allowed).build())
    }
}
