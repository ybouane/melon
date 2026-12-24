package surf.melon.mobile.drawer

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material.icons.outlined.StarBorder
import androidx.compose.material3.HorizontalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params

/** The long-press menu of a This Phone or private tab (iOS's PhoneTabMenu). */
@Composable
fun PhoneTabMenu(tab: CardState, pageKind: String, moveTargets: List<MoveTarget>, dismiss: () -> Unit, close: () -> Unit) {
    var moving by remember { mutableStateOf(false) }
    fun send(action: String, arg: String? = null) {
        dismiss()
        Melon.send("drawer.phoneTab", params("id" to tab.id, "action" to action, "arg" to arg))
    }
    val web = tab.url.startsWith("http")
    if (moving) {
        MenuItem("Move to Space", Icons.AutoMirrored.Outlined.ArrowForward) { moving = false }
        HorizontalDivider()
        moveTargets.forEach { space -> MenuItem(space.name, null) { send("move", space.id) } }
        return
    }
    val isPrivate = pageKind == "private"
    if (!isPrivate) {
        MenuItem(if (tab.pinned) "Unpin" else "Pin", Icons.Outlined.PushPin) { send(if (tab.pinned) "unpin" else "pin") }
        tab.favorite?.let { favorite ->
            MenuItem(if (favorite) "Remove from Favorites" else "Add to Favorites", if (favorite) Icons.Outlined.Star else Icons.Outlined.StarBorder) { send("favorite") }
        }
        MenuItem("Share…", Icons.Outlined.Share) { dismiss(); shareLink(tab.url) }
    }
    MenuItem("Copy Link", Icons.Outlined.ContentCopy) { send("copy") }
    if (!isPrivate) {
        if (web && moveTargets.isNotEmpty()) MenuItem("Move to Space", Icons.AutoMirrored.Outlined.ArrowForward) { moving = true }
        MenuItem("Archive", Icons.Outlined.Archive) { send("archive") }
    }
    MenuItem("Close Tab", Icons.Outlined.Close, destructive = true) { dismiss(); close() }
}

/** A synced tab's long-press menu (iOS's SyncedTabMenu). */
@Composable
fun SyncedTabMenu(row: RowState, dismiss: () -> Unit) {
    val id = row.tabId ?: return
    fun send(action: String) {
        dismiss()
        Melon.send("drawer.syncedTab", params("id" to id, "action" to action))
    }
    val url = row.url
    if (url != null) {
        MenuItem("Share…", Icons.Outlined.Share) { dismiss(); shareLink(url) }
        MenuItem("Copy Link", Icons.Outlined.ContentCopy) { send("copy") }
        if (row.canUnpin) MenuItem("Unpin", Icons.Outlined.PushPin) { send("today") }
        if (row.canPin) MenuItem("Pin", Icons.Outlined.PushPin) { send("pinned") }
        if (row.canFavorite) MenuItem("Add to Favorites", Icons.Outlined.StarBorder) { send("favorite") }
        EverywhereItem(row, dismiss)
    }
    MenuItem("Close Tab", Icons.Outlined.Close, destructive = true) {
        dismiss()
        Melon.send("drawer.close", params("kind" to "synced", "id" to id))
    }
}

/** "Show in All Spaces": a web tab as a Favorite of every Space, and back. */
@Composable
fun EverywhereItem(row: RowState, dismiss: () -> Unit) {
    val id = row.tabId ?: return
    MenuItem(
        if (row.everywhere) "Show in This Space Only" else "Add to Favorites in All Spaces",
        if (row.everywhere) Icons.Outlined.Star else Icons.Outlined.StarBorder,
    ) {
        dismiss()
        Melon.send("drawer.syncedTab", params("id" to id, "action" to if (row.everywhere) "here" else "everywhere"))
    }
}
