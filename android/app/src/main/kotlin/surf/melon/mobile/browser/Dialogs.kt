package surf.melon.mobile.browser

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CompletableDeferred
import surf.melon.mobile.ui.AlertButton
import surf.melon.mobile.ui.AlertDialog
import surf.melon.mobile.ui.OutlinedTextField

/** A question about a page: the page's own alert, confirm or prompt, or one of Melon's. */
class PageDialog(
    val title: String,
    val message: String,
    /** Null: the only button is the action. */
    val cancel: String?,
    val actions: List<String>,
    /** Non-null for a prompt: what the field starts with. */
    val text: String? = null,
    val preferred: String? = null,
    /** Closed some other way than by a button. */
    val onDismiss: () -> Unit,
    /** The action pressed (null for the cancel button) and the field's text. */
    val onChoose: (String?, String) -> Unit,
) {
    companion object {
        val queue = mutableStateListOf<PageDialog>()

        fun show(dialog: PageDialog) {
            queue.add(dialog)
        }

        fun alert(title: String, message: String) =
            show(PageDialog(title, message, cancel = null, actions = listOf("OK"), onDismiss = {}) { _, _ -> })

        /** The action pressed, or null. */
        suspend fun choose(title: String, message: String, cancel: String, actions: List<String>, preferred: String? = null): String? {
            val answer = CompletableDeferred<String?>()
            show(PageDialog(title, message, cancel, actions, preferred = preferred, onDismiss = { answer.complete(null) }) { a, _ -> answer.complete(a) })
            return answer.await()
        }
    }
}

@Composable
fun PageDialogHost() {
    val dialog = PageDialog.queue.firstOrNull() ?: return
    key(dialog) {
        var text by remember { mutableStateOf(dialog.text.orEmpty()) }
        fun done(action: String?) {
            PageDialog.queue.remove(dialog)
            dialog.onChoose(action, text)
        }
        AlertDialog(
            onDismissRequest = {
                PageDialog.queue.remove(dialog)
                dialog.onDismiss()
            },
            title = { if (dialog.title.isNotEmpty()) Text(dialog.title) },
            text = {
                Column(Modifier.heightIn(max = 320.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (dialog.message.isNotEmpty()) Text(dialog.message)
                    if (dialog.text != null) OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth(), singleLine = true)
                }
            },
            confirmButton = {
                dialog.actions.forEach { a -> AlertButton({ done(a) }) { Text(a, fontWeight = if (a == dialog.preferred) FontWeight.Bold else null) } }
            },
            dismissButton = dialog.cancel?.let { cancel -> { AlertButton({ done(null) }) { Text(cancel) } } },
        )
    }
}
