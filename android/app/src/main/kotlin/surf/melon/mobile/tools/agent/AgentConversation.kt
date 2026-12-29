package surf.melon.mobile.tools.agent

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import surf.melon.mobile.core.AppState
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.tools.ToolState
import surf.melon.mobile.ui.GlassSurface
import surf.melon.mobile.ui.StateView
import surf.melon.mobile.ui.backdropSource
import surf.melon.mobile.ui.glassPress
import surf.melon.mobile.ui.rememberBackdrop
import surf.melon.mobile.ui.softTop
import surf.melon.mobile.core.tr

/** One item of the list: a row, or one block of a reply. */
private class Part(val state: RowState, val part: Int) {
    val key = "${state.id}#$part"
}

/** The conversation: the timeline, and the composer with its banners, queue and status under it. */
@Composable
fun ConversationScreen(
    app: AppState, tabId: String, tool: ToolState, runId: String, status: StatusState?, demoScroll: List<Int>?, attachments: Attachments,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val store = remember(tabId, runId) { RowStore(tabId) }
    val pictures = remember(tabId, runId) { AgentPictures(tabId, runId) }
    var output by remember(runId) { mutableStateOf<String?>(null) }
    var file by remember(runId) { mutableStateOf<LinkTarget?>(null) }
    val list = rememberLazyListState()
    val follow = remember(runId) { Follow() }
    val statusNow by rememberUpdatedState(status)
    val actions = remember(store) { RowActions(tabId, store, canFork = { statusNow?.canFork == true }) { output = it } }
    val links = remember(tabId) {
        { url: String ->
            Host.scope.launch {
                val target = runCatching { Melon.call<LinkTarget>("agent.link", params("tabId" to tabId, "url" to url)) }.getOrNull() ?: return@launch
                val web = target.web
                if (web != null) runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(web)).addCategory(Intent.CATEGORY_BROWSABLE)) }
                else if (target.path != null) file = target
            }
            Unit
        }
    }

    DisposableEffect(store) {
        // Following, a change keeps the end in view (not while a finger or a fling is moving the list).
        store.onChange = { if (follow.following && !list.isScrollInProgress) list.requestScrollToItem(0) }
        store.start()
        onDispose {
            store.stop()
            Melon.send("agent.focus", params("tabId" to tabId, "on" to false))
        }
    }
    LifecycleResumeEffect(tabId, runId) {
        Melon.send("agent.foreground", params("tabId" to tabId, "on" to true))
        onPauseOrDispose { Melon.send("agent.foreground", params("tabId" to tabId, "on" to false)) }
    }
    // Something was sent here: show where it goes, and keep following to the answer.
    LaunchedEffect(store.jump) {
        if (store.jump > 0) {
            follow.following = true
            list.scrollToItem(0)
        }
    }
    LaunchedEffect(status?.openOutput) { status?.openOutput?.let { output = it } }

    val timeline = rememberBackdrop()
    Column(Modifier.fillMaxSize()) {
        Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
            CompositionLocalProvider(LocalLinks provides links, LocalPictures provides pictures) {
                Box(Modifier.fillMaxSize().backdropSource(timeline).background(MaterialTheme.colorScheme.background).softTop(), Alignment.TopCenter) {
                    Timeline(tabId, store, list, follow, status, actions)
                }
            }
            if (status?.refreshing == true) {
                GlassSurface(Modifier.padding(top = 8.dp), backdrop = timeline) {
                    Row(
                        Modifier.padding(horizontal = 12.dp, vertical = 6.dp).semantics(mergeDescendants = true) { contentDescription = tr("Updating the conversation") },
                        horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Spinner(12.dp)
                        Text(tr("Updating"), style = MaterialTheme.typography.labelMedium, color = AgentColors.secondary)
                    }
                }
            }
            if (!follow.following && store.rows.isNotEmpty()) {
                GlassSurface(Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp).glassPress(1.14f), backdrop = timeline) {
                    Box(
                        Modifier.size(40.dp).clickable {
                            follow.following = true
                            scope.launch { list.scrollToItem(0) }
                        }.semantics { contentDescription = tr("Scroll to the latest message") },
                        contentAlignment = Alignment.Center,
                    ) { Icon(Icons.Outlined.ArrowDownward, null, Modifier.size(20.dp)) }
                }
            }
            val error = status?.error
            when {
                status == null || !status.loaded -> Column(
                    Modifier.fillMaxSize().semantics(mergeDescendants = true) {},
                    verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically), horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Spinner(28.dp)
                    Text(tr("Loading conversation…"), style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary)
                }
                status.empty && error != null -> StateView("sparkles", tr("Can't Load the Conversation"), error, actionTitle = tr("Try Again")) {
                    Melon.send("agent.retry", params("tabId" to tabId))
                }
            }
        }
        if (status != null) {
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                Box(Modifier.widthIn(max = 760.dp)) {
                    ConversationComposer(tabId, runId, status, attachments)
                }
            }
        }
    }

    output?.let { CommandOutputSheet(tabId, it) { output = null } }
    file?.let { AgentFileSheet(app, tabId, tool, it) { file = null } }
    DemoScroll(demoScroll, status?.loaded == true, list, follow)
}

/** Whether the list stays at the newest content as it grows. */
private class Follow {
    var following by mutableStateOf(true)
}

@Composable
private fun Timeline(
    tabId: String, store: RowStore, list: LazyListState, follow: Follow, status: StatusState?, actions: RowActions,
) {
    // Newest first: the list is laid out from the bottom up.
    val parts by remember(store) {
        derivedStateOf {
            buildList {
                for (i in store.rows.indices.reversed()) {
                    val row = store.rows[i]
                    for (p in row.parts - 1 downTo 0) add(Part(row, p))
                }
            }
        }
    }
    val dragged by list.interactionSource.collectIsDraggedAsState()
    val focus = LocalFocusManager.current
    // Scrolling up to read lets go of the end; coming back to it (by hand) takes hold again.
    LaunchedEffect(dragged) {
        if (dragged) {
            follow.following = false
            focus.clearFocus()
        }
    }
    LaunchedEffect(list, follow) {
        snapshotFlow { list.isScrollInProgress to (list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset < 48) }
            .collect { (scrolling, atEnd) -> if (!scrolling && atEnd) follow.following = true }
    }

    // Older turns come in on their own as the top nears (no button).
    val nearTop by remember(list) {
        derivedStateOf {
            val info = list.layoutInfo
            info.totalItemsCount > 0 && (info.visibleItemsInfo.lastOrNull()?.index ?: 0) >= info.totalItemsCount - 4
        }
    }
    val wanted = nearTop && status?.loaded == true && status.hasEarlier
    var paging by remember { mutableStateOf(false) }
    LaunchedEffect(wanted, status?.page) {
        if (!wanted) return@LaunchedEffect
        delay(100)
        while (list.isScrollInProgress) delay(80)
        paging = true
        runCatching { Melon.call<Done>("agent.earlier", params("tabId" to tabId)) }
        paging = false
    }

    LazyColumn(
        Modifier.fillMaxSize().pointerInput(tabId) {
            // Any touch is the person working here (it keeps their other devices quiet while they do).
            awaitEachGesture {
                awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                Melon.send("agent.touched", params("tabId" to tabId))
            }
        },
        state = list, reverseLayout = true, contentPadding = PaddingValues(start = 14.dp, end = 14.dp, bottom = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        items(parts.size, key = { parts[it].key }, contentType = { parts[it].state.kind }) { i ->
            val item = parts[i]
            var height by remember { mutableStateOf(0) }
            Box(
                Modifier.widthIn(max = 720.dp).fillMaxWidth().onSizeChanged { size ->
                    // Read further up while the reply grows below: what's on screen stays where it is.
                    val grew = size.height - height
                    if (height > 0 && grew > 0 && !follow.following && !list.isScrollInProgress &&
                        list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == item.key }?.index == list.firstVisibleItemIndex &&
                        list.firstVisibleItemScrollOffset > 0
                    ) {
                        list.requestScrollToItem(list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset + grew)
                    }
                    height = size.height
                }.padding(top = gapAbove(item.state, item.part).dp),
            ) { AgentRowItem(item.state, item.part, actions) }
        }
        if (status?.hasEarlier == true) {
            item(key = "earlier") {
                Row(
                    Modifier.fillMaxWidth().padding(top = 18.dp, bottom = 6.dp).semantics(mergeDescendants = true) { contentDescription = tr("Loading earlier messages") },
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally), verticalAlignment = Alignment.CenterVertically,
                ) {
                    Spinner(14.dp)
                    Text(tr("Loading earlier messages…"), style = MaterialTheme.typography.bodySmall, color = AgentColors.secondary.copy(alpha = if (paging || status.loadingEarlier) 1f else 0.6f))
                }
            }
        }
    }
}

/** `MELON_DEMO_AGENT_SCROLL=up` (screenshots): scroll to the top once loaded, as a person reading back would. */
@Composable
private fun DemoScroll(demo: List<Int>?, loaded: Boolean, list: LazyListState, follow: Follow) {
    if (demo == null || !loaded) return
    LaunchedEffect(Unit) {
        delay(demo[0].toLong())
        follow.following = false
        repeat(demo[1]) {
            val total = list.layoutInfo.totalItemsCount
            if (total > 0) list.scrollToItem(total - 1)
            delay(1200)
        }
    }
}
