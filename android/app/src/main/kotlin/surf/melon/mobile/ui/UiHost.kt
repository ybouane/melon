package surf.melon.mobile.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.os.VibrationEffect
import android.os.Vibrator
import android.view.HapticFeedbackConstants
import android.view.inputmethod.InputMethodManager
import java.io.ByteArrayOutputStream
import kotlinx.serialization.json.jsonPrimitive
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.tr

/** Haptics, clipboard, keyboard and the demo's drawn pictures. */
fun installUiHost(context: Context) {
    Host.on("haptic") { p ->
        val view = Host.activity?.window?.decorView ?: return@on
        view.performHapticFeedback(
            when (p["kind"]?.jsonPrimitive?.content) {
                "select" -> HapticFeedbackConstants.CLOCK_TICK
                "success" -> if (android.os.Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.LONG_PRESS
                else -> HapticFeedbackConstants.KEYBOARD_TAP
            },
        )
    }
    Host.on("clipboard.copy") { p ->
        context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(tr("Melon"), p["text"]?.jsonPrimitive?.content))
    }
    Host.on("keyboard.dismiss") {
        val activity = Host.activity ?: return@on
        activity.currentFocus?.let { view ->
            activity.getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(view.windowToken, 0)
            view.clearFocus()
        }
    }
    Host.onSync("demo.image") { path -> demoCard(String(path).substringAfterLast('/')) }
    Host.onSync("demo.image.sample") { demoSample() }
}

private fun png(bitmap: Bitmap) = ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()

/** DemoImages.card on iOS: a gradient card with the file's name. */
private fun demoCard(name: String): ByteArray {
    val bitmap = Bitmap.createBitmap(640, 420, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    val hue = name.codePoints().toArray().fold(7) { a, c -> (a * 31 + c) % 360 } / 360f
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    paint.shader = LinearGradient(
        0f, 0f, 640f, 420f, android.graphics.Color.HSVToColor(floatArrayOf(hue * 360, 0.6f, 0.9f)),
        android.graphics.Color.HSVToColor(floatArrayOf((hue + 0.16f) % 1f * 360, 0.7f, 0.7f)), Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, 0f, 640f, 420f, paint)
    paint.shader = null
    paint.color = android.graphics.Color.WHITE
    paint.textSize = 30f
    paint.typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
    canvas.drawText(name, 28f, 420f - 64 + 28, paint)
    return png(bitmap)
}

/** DemoImages.sample on iOS: a watermelon slice on a warm gradient. */
private fun demoSample(): ByteArray {
    val bitmap = Bitmap.createBitmap(640, 480, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    paint.shader = LinearGradient(0f, 0f, 640f, 480f, 0xFFFA5C6B.toInt(), 0xFFFCB861.toInt(), Shader.TileMode.CLAMP)
    canvas.drawRect(0f, 0f, 640f, 480f, paint)
    paint.shader = null
    paint.color = 0xFF338C4D.toInt()
    canvas.drawOval(RectF(170f, 90f, 470f, 390f), paint)
    paint.color = 0xFFF24D59.toInt()
    canvas.drawOval(RectF(190f, 110f, 450f, 370f), paint)
    paint.color = 0xD91A1A1A.toInt()
    for ((x, y) in listOf(260 to 190, 330 to 170, 380 to 230, 300 to 260, 240 to 280, 350 to 300)) {
        canvas.drawOval(RectF(x.toFloat(), y.toFloat(), x + 14f, y + 22f), paint)
    }
    return png(bitmap)
}
