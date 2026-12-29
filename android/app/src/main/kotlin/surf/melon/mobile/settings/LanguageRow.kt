package surf.melon.mobile.settings

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.Language as LanguageIcon
import androidx.compose.material.icons.outlined.UnfoldMore
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import surf.melon.mobile.core.L10n
import surf.melon.mobile.core.Language
import surf.melon.mobile.core.tr
import surf.melon.mobile.ui.DropdownMenu

/** Settings ▸ Language: the system's, or one of Melon's, each under its own name. It applies at once. */
@Composable
internal fun SectionScope.LanguageRow() {
    val context = LocalContext.current
    val activity = LocalActivity.current
    var open by remember { mutableStateOf(false) }
    val chosen = Language.chosen(context)
    val options = listOf("" to tr("System")) + L10n.languages
    FormRow(tr("Language"), icon = Icons.Outlined.LanguageIcon, onClick = { open = true }, longTrailing = false) {
        Box {
            Icon(Icons.Outlined.UnfoldMore, options.firstOrNull { it.first == chosen }?.second)
            DropdownMenu(open, onDismissRequest = { open = false }) {
                for ((code, name) in options) {
                    DropdownMenuItem(
                        text = { Text(name) },
                        trailingIcon = if (code == chosen) ({ Icon(Icons.Filled.Check, tr("Selected")) }) else null,
                        onClick = {
                            open = false
                            if (code != chosen) {
                                Language.choose(context, code)
                                // Android 13 and later do this themselves.
                                if (android.os.Build.VERSION.SDK_INT < 33) activity?.recreate()
                            }
                        },
                    )
                }
            }
        }
    }
}
