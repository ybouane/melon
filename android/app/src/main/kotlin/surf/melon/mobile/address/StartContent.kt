package surf.melon.mobile.address

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imeNestedScroll
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import surf.melon.mobile.browser.Favicon
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params
import surf.melon.mobile.drawer.AgentStatusDot
import surf.melon.mobile.drawer.BadgeState
import surf.melon.mobile.ui.argb
import surf.melon.mobile.ui.glassPlate
import surf.melon.mobile.ui.glassPress
import surf.melon.mobile.ui.softTop
import surf.melon.mobile.ui.symbolIcon
import surf.melon.mobile.core.tr

/** The empty state of the fresh search screen: the wordmark, favorites, and the agents and tabs to jump back into. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun StartContent(state: AddressState, hero: MelonHeroField, paused: Boolean) {
    val focus = LocalFocusManager.current
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val height = maxHeight
        val scroll = rememberScrollState()
        // With little room (keyboard up) the lists show first, next to the field.
        LaunchedEffect(height, state.tabs.size, state.agents.size) { scroll.scrollTo(scroll.maxValue) }
        Column(
            // Scrolling takes the keyboard along, as on the iPhone.
            Modifier.fillMaxWidth().imeNestedScroll().softTop(36.dp) { scroll.value / 60f }.verticalScroll(scroll).heightIn(min = height).pointerInput(Unit) { detectTapGestures { focus.clearFocus() } },
            // The tablet's start page has no field under it: its content is centered in the pane.
            verticalArrangement = Arrangement.spacedBy(26.dp, if (state.padLayout) Alignment.CenterVertically else Alignment.Bottom),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Spacer(Modifier.height(14.dp))
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (state.isPhone && !state.isPrivate) {
                    MelonHeroLogo(hero, 116.dp, paused)
                } else {
                    SpaceMark(state.isPrivate, argb(state.mark))
                }
                Text(state.title, style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
            }
            if (!state.isPrivate && state.favorites.isNotEmpty()) FavoritesGrid(state.favorites)
            if (state.tabs.isNotEmpty() || state.agents.isNotEmpty()) JumpBackIn(state)
            // With room to spare the wordmark sits mid-screen rather than on the lists.
            Spacer(Modifier.height(if (state.padLayout) 14.dp else (height * 0.12f)))
        }
    }
}

/** iOS's `circle.hexagongrid.circle.fill` (or the crossed-out eye) in a tinted disc. */
@Composable
private fun SpaceMark(private: Boolean, color: Color) {
    Box(Modifier.size(44.dp).background(color.copy(alpha = 0.25f), CircleShape), contentAlignment = Alignment.Center) {
        if (private) {
            Icon(Icons.Outlined.VisibilityOff, null, Modifier.size(24.dp), tint = color)
        } else {
            Canvas(Modifier.size(28.dp)) {
                val dot = size.width * 0.14f
                val ring = dot * 2.25f
                drawCircle(color, dot, center)
                for (i in 0 until 6) {
                    val angle = i * PI.toFloat() / 3
                    drawCircle(color, dot, center + Offset(cos(angle) * ring, sin(angle) * ring))
                }
            }
        }
    }
}

@Composable
private fun FavoritesGrid(favorites: List<FavoriteTile>) {
    Column(Modifier.widthIn(max = 520.dp).padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        favorites.chunked(4).forEach { row ->
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                row.forEach { favorite ->
                    Column(
                        Modifier.weight(1f).clickable(interactionSource = null, indication = null) { Melon.send("address.favorite", params("id" to favorite.id)) },
                        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(Modifier.size(58.dp).glassPress().glassPlate(RoundedCornerShape(18.dp)), propagateMinConstraints = true) {
                            Box(contentAlignment = Alignment.Center) { Favicon(favorite.url, 26.dp) }
                        }
                        Text(favorite.title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.labelSmall)
                    }
                }
                repeat(4 - row.size) { Spacer(Modifier.weight(1f)) }
            }
        }
    }
}

@Composable
private fun JumpBackIn(state: AddressState) {
    Column(Modifier.widthIn(max = 600.dp).fillMaxWidth().padding(horizontal = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            tr("JUMP BACK IN"), Modifier.padding(horizontal = 14.dp), style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        state.agents.forEach { agent ->
            Row(
                Modifier.fillMaxWidth().clickable { Melon.send("address.agent", params("id" to agent.id)) }.heightIn(min = 48.dp)
                    .padding(horizontal = 14.dp).semantics(mergeDescendants = true) { contentDescription = "${agent.label}, ${agent.detail}" },
                horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.size(18.dp)) {
                    Icon(symbolIcon("sparkles") ?: Icons.Outlined.AutoAwesome, null, Modifier.size(18.dp))
                    if (agent.running || agent.attention != "none") {
                        AgentStatusDot(BadgeState(agent.attention, agent.running), 10.dp, Modifier.align(Alignment.TopEnd).offset(4.dp, (-4).dp))
                    }
                }
                Column(Modifier.weight(1f)) {
                    Text(agent.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        agent.detail, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall,
                        color = if (agent.needsYou) argb(0xFFFF9F0A) else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        state.tabs.forEach { tab ->
            Row(
                Modifier.fillMaxWidth().clickable { Melon.send("address.tab", params("id" to tab.id)) }.heightIn(min = 44.dp).padding(horizontal = 14.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
            ) {
                Favicon(tab.url, 18.dp)
                Text(tab.title, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
