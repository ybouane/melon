package surf.melon.mobile.browser

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import surf.melon.mobile.ui.Glass
import surf.melon.mobile.ui.GlassSurface
import surf.melon.mobile.core.tr

/** Find on Page (iOS uses the system's find bar). */
object FindBar {
    /** The page being searched. */
    var key by mutableStateOf<String?>(null)
        private set
    var query by mutableStateOf("")
        private set
    var count by mutableIntStateOf(0)
        private set
    var current by mutableIntStateOf(0)
        private set

    private val web get() = key?.let { WebPages.pages[it] }?.webView

    fun open(page: String) {
        close()
        key = page
        web?.setFindListener { active, matches, _ ->
            count = matches
            current = if (matches > 0) active + 1 else 0
        }
    }

    fun search(text: String) {
        query = text
        if (text.isEmpty()) {
            web?.clearMatches()
            count = 0
            current = 0
        } else {
            web?.findAllAsync(text)
        }
    }

    fun step(forward: Boolean) {
        web?.findNext(forward)
    }

    fun close() {
        web?.clearMatches()
        web?.setFindListener(null)
        key = null
        query = ""
        count = 0
        current = 0
    }
}

@Composable
fun FindOnPageBar() {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    BackHandler { FindBar.close() }
    GlassSurface(Modifier.padding(horizontal = 10.dp, vertical = 6.dp), RoundedCornerShape(30.dp), Glass.panel()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            TextField(
                FindBar.query, FindBar::search,
                Modifier.weight(1f).focusRequester(focus),
                placeholder = { Text(tr("Find on Page")) },
                singleLine = true,
                suffix = { if (FindBar.query.isNotEmpty()) Text(tr("{current} of {count}", "current" to FindBar.current, "count" to FindBar.count)) },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { FindBar.step(true) }),
                colors = TextFieldDefaults.colors(focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent, focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent),
                shape = androidx.compose.foundation.shape.CircleShape,
            )
            IconButton(onClick = { FindBar.step(false) }, enabled = FindBar.count > 0) { Icon(Icons.Outlined.KeyboardArrowUp, tr("Previous match")) }
            IconButton(onClick = { FindBar.step(true) }, enabled = FindBar.count > 0) { Icon(Icons.Outlined.KeyboardArrowDown, tr("Next match")) }
            TextButton(onClick = FindBar::close) { Text(tr("Done")) }
        }
    }
}
