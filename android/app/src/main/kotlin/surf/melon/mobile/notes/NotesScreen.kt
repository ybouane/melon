package surf.melon.mobile.notes

import android.content.Context
import androidx.compose.runtime.Composable
import surf.melon.mobile.core.AppState
import surf.melon.mobile.ui.StateView

@Composable
fun NotesScreen(app: AppState, spaceId: String) {
    StateView("note.text", "Notes")
}

/** What Swift asks of this feature. */
fun installNotesHost(context: Context) {}
