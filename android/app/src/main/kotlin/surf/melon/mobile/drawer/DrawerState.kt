package surf.melon.mobile.drawer

import kotlinx.serialization.Serializable

// The "drawer.switcher" and "drawer.page" topics (native/Sources/MelonAndroid/Features/DrawerFeature.swift).

@Serializable
data class BadgeState(val attention: String, val running: Boolean, val label: String? = null)

@Serializable
data class SpaceChip(val id: String, val name: String, val icon: String? = null, val image: String? = null, val badge: BadgeState? = null)

@Serializable
data class UndoState(val id: String, val title: String, val url: String, val isPrivate: Boolean)

@Serializable
data class SwitcherState(val spaces: List<SpaceChip>, val selected: String, val undo: UndoState? = null)

@Serializable
data class StatusState(val kind: String, val short: String, val route: String? = null, val accessibility: String)

/** A This Phone or private tab. */
@Serializable
data class CardState(
    val id: String,
    val title: String,
    val address: String,
    val url: String,
    val secure: Boolean,
    val selected: Boolean,
    val pinned: Boolean,
    val favorite: Boolean? = null,
)

@Serializable
data class GroupState(val kind: String, val folderId: String? = null)

/** One row of a synced sidebar: a tab, a split group or a folder. */
@Serializable
data class RowState(
    val rowId: String,
    val type: String,
    val group: GroupState,
    val draggable: Boolean,
    val title: String,
    val subtitle: String? = null,
    val selected: Boolean = false,
    val tabId: String? = null,
    val symbol: String? = null,
    val url: String? = null,
    val closable: Boolean = false,
    val badge: BadgeState? = null,
    val phoneOnly: Boolean = false,
    val canUnpin: Boolean = false,
    val canPin: Boolean = false,
    val canFavorite: Boolean = false,
    val everywhere: Boolean = false,
    val folderId: String? = null,
    val collapsed: Boolean? = null,
    val count: Int? = null,
    val children: List<RowState>? = null,
    val vertical: Boolean? = null,
    val leaves: List<RowState>? = null,
)

@Serializable
data class MoveTarget(val id: String, val name: String)

@Serializable
data class PageState(
    val id: String,
    /** "phone", "private" or "synced". */
    val kind: String,
    val name: String,
    val icon: String? = null,
    val image: String? = null,
    val subtitle: String,
    val status: StatusState? = null,
    val hasSettings: Boolean,
    val hasTools: Boolean,
    val hasNotes: Boolean,
    val connectTitle: String? = null,
    val privateActive: Boolean,
    val canCloseAll: Boolean,
    val signIn: String? = null,
    val pinned: List<CardState> = emptyList(),
    val tabs: List<CardState> = emptyList(),
    val showsArchive: Boolean = false,
    val moveTargets: List<MoveTarget> = emptyList(),
    val favorites: List<RowState> = emptyList(),
    val pinnedRows: List<RowState> = emptyList(),
    val rows: List<RowState> = emptyList(),
)
