package surf.melon.mobile.ui

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.automirrored.outlined.Notes
import androidx.compose.material.icons.outlined.*
import androidx.compose.ui.graphics.vector.ImageVector

/** Material icons for the SF Symbol names that arrive as data (Space icons, connection states). Null when unknown. */
fun symbolIcon(name: String?): ImageVector? = when (name?.removeSuffix(".fill")) {
    "folder" -> Icons.Outlined.Folder
    "doc", "doc.text" -> Icons.AutoMirrored.Outlined.InsertDriveFile
    "terminal", "apple.terminal" -> Icons.Outlined.Terminal
    "globe" -> Icons.Outlined.Language
    "star" -> Icons.Outlined.StarBorder
    "heart" -> Icons.Outlined.FavoriteBorder
    "house" -> Icons.Outlined.Home
    "briefcase" -> Icons.Outlined.WorkOutline
    "hammer", "wrench.and.screwdriver" -> Icons.Outlined.Build
    "paintbrush", "paintpalette" -> Icons.Outlined.Palette
    "book", "books.vertical" -> Icons.Outlined.MenuBook
    "book.closed" -> Icons.Outlined.Book
    "server.rack" -> Icons.Outlined.Dns
    "key" -> Icons.Outlined.Key
    "exclamationmark.arrow.triangle.2.circlepath" -> Icons.Outlined.SyncProblem
    "cloud", "icloud" -> Icons.Outlined.Cloud
    "icloud.slash" -> Icons.Outlined.CloudOff
    "lock", "lock.shield" -> Icons.Outlined.Lock
    "lock.open" -> Icons.Outlined.LockOpen
    "xmark.square" -> Icons.Outlined.DisabledByDefault
    "moon.zzz", "moon" -> Icons.Outlined.Bedtime
    "hand.raised" -> Icons.Outlined.BackHand
    "exclamationmark.shield" -> Icons.Outlined.GppMaybe
    "exclamationmark.triangle" -> Icons.Outlined.Warning
    "qrcode.viewfinder", "qrcode" -> Icons.Outlined.QrCodeScanner
    "link" -> Icons.Outlined.Link
    "antenna.radiowaves.left.and.right" -> Icons.Outlined.Sensors
    "sparkles" -> Icons.Outlined.AutoAwesome
    "arrow.triangle.branch" -> Icons.Outlined.AccountTree
    "note.text", "square.and.pencil" -> Icons.Outlined.EditNote
    "checklist" -> Icons.Outlined.Checklist
    "magnifyingglass" -> Icons.Outlined.Search
    "waveform", "waveform.path.ecg" -> Icons.Outlined.MonitorHeart
    "play.rectangle" -> Icons.Outlined.SmartDisplay
    "camera" -> Icons.Outlined.PhotoCamera
    "cart" -> Icons.Outlined.ShoppingCart
    "gamecontroller" -> Icons.Outlined.SportsEsports
    "graduationcap" -> Icons.Outlined.School
    "music.note" -> Icons.Outlined.MusicNote
    "airplane" -> Icons.Outlined.Flight
    "chevron.left.forwardslash.chevron.right" -> Icons.Outlined.Code
    "eye" -> Icons.Outlined.Visibility
    "eye.slash" -> Icons.Outlined.VisibilityOff
    "text.alignleft" -> Icons.AutoMirrored.Outlined.Notes
    "arrow.up.right" -> Icons.Outlined.NorthEast
    "clock" -> Icons.Outlined.Schedule
    "square.on.square" -> Icons.Outlined.FilterNone
    "mic" -> Icons.Outlined.Mic
    "location" -> Icons.Outlined.LocationOn
    "bell" -> Icons.Outlined.Notifications
    "doc.on.clipboard" -> Icons.Outlined.ContentPaste
    "iphone" -> Icons.Outlined.Smartphone
    "ipad" -> Icons.Outlined.TabletAndroid
    "rectangle.dashed" -> Icons.Outlined.CropFree
    else -> null
}
