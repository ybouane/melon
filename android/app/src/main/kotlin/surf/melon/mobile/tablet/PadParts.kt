package surf.melon.mobile.tablet

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.ViewSidebar
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.PathData
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

internal object PadIcons {
    /** Drawn flipped: the column is on the left. */
    val sidebar = Icons.Outlined.ViewSidebar
    val back = Icons.AutoMirrored.Outlined.ArrowBack
    val forward = Icons.AutoMirrored.Outlined.ArrowForward
    val reload = Icons.Outlined.Refresh
    val stop = Icons.Outlined.Close
    val share = Icons.Outlined.Share
    val options = Icons.Outlined.Tune
    /** Two panes side by side, outlined, and filled while the split is open. */
    val split = panes(filled = false)
    val splitOn = panes(filled = true)
    val add = Icons.Outlined.Add

    private fun panes(filled: Boolean): ImageVector = ImageVector.Builder("panes", 24.dp, 24.dp, 24f, 24f).apply {
        for (left in listOf(3f, 13.25f)) {
            addPath(
                PathData {
                    val right = left + 7.75f
                    moveTo(left + 2f, 5f); lineTo(right - 2f, 5f); quadTo(right, 5f, right, 7f)
                    lineTo(right, 17f); quadTo(right, 19f, right - 2f, 19f)
                    lineTo(left + 2f, 19f); quadTo(left, 19f, left, 17f)
                    lineTo(left, 7f); quadTo(left, 5f, left + 2f, 5f); close()
                },
                fill = if (filled) SolidColor(Color.Black) else null,
                stroke = SolidColor(Color.Black),
                strokeLineWidth = 1.7f,
            )
        }
    }.build()
}

/** A toolbar button: a quiet symbol with the pointer's highlight around it. */
@Composable
internal fun PadButton(
    icon: ImageVector,
    label: String,
    tint: Color,
    enabled: Boolean = true,
    flip: Boolean = false,
    onClick: () -> Unit,
) {
    Box(
        Modifier.size(40.dp, 36.dp).clip(RoundedCornerShape(10.dp)).clickable(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = label },
        Alignment.Center,
    ) {
        Icon(
            icon, null,
            Modifier.size(20.dp).alpha(if (enabled) 1f else 0.4f).then(if (flip) Modifier.scale(-1f, 1f) else Modifier),
            tint = tint,
        )
    }
}
