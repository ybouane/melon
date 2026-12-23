package surf.melon.mobile.ui

import android.util.Base64
import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** A full-screen explanation with one action (iOS's StateView). */
@Composable
fun StateView(symbol: String, title: String, message: String? = null, progress: Boolean = false, actionTitle: String? = null, onAction: () -> Unit = {}) {
    Column(
        Modifier.fillMaxSize().padding(32.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        if (progress) CircularProgressIndicator(Modifier.size(32.dp))
        else symbolIcon(symbol)?.let { Icon(it, null, Modifier.size(52.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
        Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
        message?.let { Text(it, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center) }
        actionTitle?.let { FilledTonalButton(onClick = onAction) { Text(it) } }
    }
}

/** A Space's icon: its uploaded picture, an emoji, a symbol, else its first letter. */
@Composable
fun SpaceIcon(icon: String?, image: String?, name: String, size: Dp = 18.dp) {
    Box(Modifier.size(size * 1.4f), contentAlignment = Alignment.Center) {
        val picture = remember(image, icon) {
            if (icon?.startsWith("img:") != true || image == null) null
            else Base64.decode(image, Base64.DEFAULT).let { BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() }
        }
        val letter = name.take(1).uppercase().ifEmpty { "•" }
        val symbol = symbolIcon(icon)
        when {
            picture != null -> Image(picture, null, Modifier.size(size * 1.2f).clip(RoundedCornerShape(size * 0.34f)), contentScale = ContentScale.Crop)
            !icon.isNullOrEmpty() && !icon.contains('.') && !icon.startsWith("img:") && icon.codePoints().anyMatch { it > 0x2000 } ->
                Text(icon, fontSize = size.value.sp)
            symbol != null -> Icon(symbol, null, Modifier.size(size))
            else -> Text(letter, fontSize = (size.value * 0.8f).sp, fontWeight = FontWeight.Bold)
        }
    }
}
