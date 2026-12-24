package surf.melon.mobile.browser

import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.serialization.Serializable
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params

@Serializable private data class IconState(val path: String? = null, val revision: Int = 0)

private val icons = LruCache<String, ImageBitmap>(200)

/** A site's icon (the ones Swift's FaviconStore keeps), a globe until there is one. */
@Composable
fun Favicon(url: String?, size: Dp = 18.dp, tint: Color = LocalContentColor.current.copy(alpha = 0.6f), network: Boolean = true) {
    val web = url != null && (url.startsWith("http://") || url.startsWith("https://"))
    val state = if (web) Melon.topic<IconState>("web.favicon", params("url" to url, "network" to network)) else null
    val image = remember(state?.path, state?.revision) {
        val path = state?.path ?: return@remember null
        icons.get("$path@${state.revision}") ?: BitmapFactory.decodeFile(path)?.asImageBitmap()?.also { icons.put("$path@${state.revision}", it) }
    }
    val modifier = Modifier.size(size).clip(RoundedCornerShape(size * 0.22f))
    if (image != null) Image(image, null, modifier) else Icon(Icons.Outlined.Language, null, modifier, tint = tint)
}
