package surf.melon.mobile.core

import kotlinx.serialization.Serializable

// The "app" topic (native/Sources/MelonAndroid/Features/AppState.swift).

@Serializable
data class RefState(val kind: String, val id: String)

@Serializable
data class RouteState(
    /** "web", "tool" or "notes". */
    val kind: String,
    val ref: RefState? = null,
    val key: String? = null,
    val tabId: String? = null,
    val toolKind: String? = null,
    val title: String? = null,
    val spaceId: String,
)

@Serializable
data class SheetState(val kind: String, val arg: String? = null)

/** ARGB colors as unsigned 32-bit numbers. */
@Serializable
data class ThemeState(
    val style: String,
    val light: Boolean,
    val inkIsDark: Boolean,
    val accent: Long,
    val frame: Long,
    val tone: Long,
    val surface: Long,
    val glassTint: Long,
    val mark: Long,
    val pillAlpha: Double,
    val fieldAlpha: Double,
    val grain: Double,
    val accentHex: String? = null,
    val accent2Hex: String? = null,
)

@Serializable
data class SpaceState(
    val id: String,
    val name: String,
    val icon: String? = null,
    val image: String? = null,
    val theme: ThemeState,
    val tabCount: Int,
)

@Serializable
data class AppState(
    val route: RouteState? = null,
    val addressActive: Boolean,
    val addressOpensNewTab: Boolean,
    val focusToken: Int,
    val drawer: Boolean,
    val sheet: SheetState? = null,
    val selectedSpaceId: String,
    val activeSpaceId: String,
    val spaces: List<SpaceState>,
    val theme: ThemeState,
    val isPrivateActive: Boolean,
    val padSidebarVisible: Boolean,
    val padSidebarWidth: Double,
    val padSplitOn: Boolean,
    val padOther: RouteState? = null,
    val padFocusIsLeft: Boolean,
    val padCommandBar: Boolean,
    val padPeek: Boolean,
) {
    fun space(id: String) = spaces.firstOrNull { it.id == id }
}
