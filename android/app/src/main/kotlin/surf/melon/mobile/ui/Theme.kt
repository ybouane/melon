package surf.melon.mobile.ui

import android.graphics.Bitmap
import android.util.Base64
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.ImageShader
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.unit.IntSize
import java.nio.ByteBuffer
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.params

/** The iOS app's accent (Assets.xcassets/AccentColor). */
object MelonColors {
    val accentLight = Color(0xFF5A9E3A)
    val accentDark = Color(0xFF7AC74F)
}

@Composable
fun MelonTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val colors = if (dark) {
        darkColorScheme(
            primary = MelonColors.accentDark, onPrimary = Color.Black, background = Color.Black, onBackground = Color.White,
            surface = Color(0xFF1C1C1E), onSurface = Color.White, surfaceVariant = Color(0xFF2C2C2E), onSurfaceVariant = Color(0x99EBEBF5),
            surfaceContainer = Color(0xFF1C1C1E), surfaceContainerHigh = Color(0xFF2C2C2E), surfaceContainerLow = Color(0xFF1C1C1E),
            outlineVariant = Color(0x59545458), secondaryContainer = Color(0xFF2C2C2E), onSecondaryContainer = Color.White,
        )
    } else {
        lightColorScheme(
            primary = MelonColors.accentLight, onPrimary = Color.White, background = Color.White, onBackground = Color.Black,
            // surfaceVariant differs from surfaceContainer by a hair: Material picks a surface's text colour by matching its
            // fill, and would give every surfaceContainer card the grey of surfaceVariant.
            surface = Color.White, onSurface = Color.Black, surfaceVariant = Color(0xFFF2F2F6), onSurfaceVariant = Color(0x993C3C43),
            surfaceContainer = Color(0xFFF2F2F7), surfaceContainerHigh = Color(0xFFE5E5EA), surfaceContainerLow = Color(0xFFF2F2F7),
            outlineVariant = Color(0x2E3C3C43), secondaryContainer = Color(0xFFE5E5EA), onSecondaryContainer = Color.Black,
        )
    }
    MaterialTheme(colorScheme = colors, content = content)
}

fun argb(value: Long) = Color(value.toInt())

/** Text and control colors over a Space's surface, as the Mac and iOS pick them. */
val ThemeState.ink: Color get() = if (inkIsDark) Color.Black else Color.White
val ThemeState.text: Color get() = ink.copy(alpha = if (inkIsDark) 0.95f else 0.92f)
val ThemeState.muted: Color get() = ink.copy(alpha = if (inkIsDark) 0.74f else 0.62f)
val ThemeState.faint: Color get() = ink.copy(alpha = if (inkIsDark) 0.52f else 0.45f)
val ThemeState.pill: Color get() = ink.copy(alpha = pillAlpha.toFloat())
val ThemeState.field: Color get() = ink.copy(alpha = fieldAlpha.toFloat())
/** The stored color, for small marks. */
val ThemeState.accentColor: Color get() = argb(accent)
/** For floating controls over a page. */
val ThemeState.controlTint: Color get() = argb(tone).copy(alpha = if (light) 0.5f else 0.62f)

private val meshCache = HashMap<String, ImageBitmap>()
private var grainCache: ImageBitmap? = null

private suspend fun meshImage(theme: ThemeState): ImageBitmap? {
    val second = theme.accent2Hex ?: return null
    val key = "${theme.accentHex}/$second/${theme.light}"
    meshCache[key]?.let { return it }
    val data: String = Melon.call("theme.mesh", params("accent" to theme.accentHex, "accent2" to second, "light" to theme.light, "width" to 240, "height" to 150))
    val bitmap = Bitmap.createBitmap(240, 150, Bitmap.Config.ARGB_8888)
    bitmap.copyPixelsFromBuffer(ByteBuffer.wrap(Base64.decode(data, Base64.DEFAULT)))
    return bitmap.asImageBitmap().also { if (meshCache.size > 32) meshCache.clear(); meshCache[key] = it }
}

private suspend fun grainImage(): ImageBitmap {
    grainCache?.let { return it }
    val bytes = Base64.decode(Melon.call<String>("theme.grain"), Base64.DEFAULT)
    val side = 384
    val pixels = IntArray(side * side) { val v = bytes[it].toInt() and 0xFF; (0xFF shl 24) or (v shl 16) or (v shl 8) or v }
    return Bitmap.createBitmap(pixels, side, side, Bitmap.Config.ARGB_8888).asImageBitmap().also { grainCache = it }
}

/**
 * A Space's surface: the frame tone, or its two-color gradient, under film grain (Flat), or the color Glass shows where
 * there is nothing behind it. This Phone is the system background.
 */
@Composable
fun SpaceBackground(theme: ThemeState, modifier: Modifier = Modifier, content: @Composable () -> Unit = {}) {
    val mesh by produceState<ImageBitmap?>(null, theme.accentHex, theme.accent2Hex, theme.light) { value = meshImage(theme) }
    val grain by produceState<ImageBitmap?>(null, theme.grain > 0) { if (theme.grain > 0) value = grainImage() }
    val base = if (theme.style == "liquid") MaterialTheme.colorScheme.surfaceContainer else argb(theme.surface)
    Box(
        modifier.background(base).drawWithContent {
            mesh?.let { drawImage(it, dstSize = IntSize(size.width.toInt(), size.height.toInt()), filterQuality = FilterQuality.Medium) }
            val tile = grain
            if (theme.grain > 0 && tile != null) {
                drawRect(ShaderBrush(ImageShader(tile, TileMode.Repeated, TileMode.Repeated)), alpha = theme.grain.toFloat(), blendMode = BlendMode.Overlay)
            }
            drawContent()
        },
    ) { content() }
}
