package surf.melon.mobile.settings

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.MelonError

/** A call to Swift the screen waits for: busy meanwhile, and the message when it fails. */
internal class Work(private val scope: CoroutineScope) {
    var busy by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)

    fun run(name: String, params: JsonObject = JsonObject(emptyMap()), failed: () -> Unit = {}, done: () -> Unit = {}) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                Melon.call<JsonElement>(name, params)
                done()
            } catch (e: MelonError) {
                error = e.message
                failed()
            } finally {
                busy = false
            }
        }
    }
}

@Composable
internal fun rememberWork(): Work {
    val scope = rememberCoroutineScope()
    return remember { Work(scope) }
}
