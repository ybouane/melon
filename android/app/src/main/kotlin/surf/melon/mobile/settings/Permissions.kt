package surf.melon.mobile.settings

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import surf.melon.mobile.core.Host

/** Runtime permissions asked for from outside a screen. */
internal object Permissions {
    private val waiting = HashMap<String, Deferred<Boolean>>()
    // Android shows one permission dialog at a time and answers "no" to a second one asked meanwhile.
    private val dialog = Mutex()
    private var next = 0

    fun granted(context: Context, permission: String) = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /** Asks in turn, once however many callers wait; false when there is no screen to ask on. UI thread only. */
    suspend fun request(permission: String): Boolean {
        if (granted(Host.context, permission)) return true
        // Not the caller's coroutine: a screen that goes away leaves the answer to whoever else waits for it.
        val answer = waiting.getOrPut(permission) {
            Host.scope.async(start = CoroutineStart.LAZY) {
                try {
                    dialog.withLock { granted(Host.context, permission) || ask(permission) }
                } finally {
                    waiting.remove(permission)
                }
            }
        }
        return answer.await()
    }

    private suspend fun ask(permission: String): Boolean {
        val activity = Host.activity as? ComponentActivity ?: return false
        val answer = CompletableDeferred<Boolean>()
        val launcher = activity.activityResultRegistry.register("melon.permission.${next++}", ActivityResultContracts.RequestPermission()) {
            answer.complete(it)
        }
        launcher.launch(permission)
        return try { answer.await() } finally { launcher.unregister() }
    }
}

/**
 * Android 17 guards the local network behind a permission, as iOS does: asked for when a server is to be found or paired
 * on it, never for the internet or a cable (`adb reverse`).
 */
internal object LocalNetwork {
    private const val PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK"

    /** False once refused (or before the answer): searching then would bring up the system's device picker instead. */
    suspend fun ensure(): Boolean = Build.VERSION.SDK_INT < 37 || Permissions.request(PERMISSION)

    /** Before using a pairing link or address that names a machine on this network. */
    suspend fun ensureFor(link: String) {
        val uri = Uri.parse(link.trim())
        val addresses = if (uri.scheme == "melon") runCatching { uri.getQueryParameters("u") }.getOrDefault(emptyList()) else listOf(link.trim())
        if (addresses.any { isLocal(Uri.parse(it).host) }) ensure()
    }

    private fun isLocal(host: String?): Boolean {
        val h = host?.lowercase()?.removeSurrounding("[", "]") ?: return false
        if (h.endsWith(".local") || h.startsWith("fe80:") || (h.contains(':') && (h.startsWith("fd") || h.startsWith("fc")))) return true
        val parts = h.split('.').mapNotNull { it.toIntOrNull() }
        if (parts.size != 4) return false
        val (a, b) = parts
        return a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168) || (a == 169 && b == 254) || (a == 100 && b in 64..127)
    }
}
