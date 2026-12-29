package surf.melon.mobile.core

import android.app.LocaleManager
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.os.LocaleList
import java.util.Locale

/**
 * The language Melon shows: the system's, or the one chosen in Settings. Android 13 and later keep the choice (the
 * system's own per-app language screen shows the same value); before that Melon keeps it and applies it to itself.
 */
object Language {
    private fun prefs(context: Context) = context.getSharedPreferences("language", Context.MODE_PRIVATE)

    /** The chosen code, or "" for the system's. */
    fun chosen(context: Context): String =
        if (Build.VERSION.SDK_INT >= 33) {
            context.getSystemService(LocaleManager::class.java).applicationLocales
                .let { if (it.isEmpty) "" else L10n.pick(listOf(it[0].toLanguageTag())) }
        } else prefs(context).getString("code", "").orEmpty()

    /** Android 13 and later recreate the activity themselves; before that the caller does. */
    fun choose(context: Context, code: String) {
        if (Build.VERSION.SDK_INT >= 33) {
            context.getSystemService(LocaleManager::class.java).applicationLocales =
                if (code.isEmpty()) LocaleList.getEmptyLocaleList() else LocaleList.forLanguageTags(code)
        } else prefs(context).edit().putString("code", code).apply()
    }

    /** A base context in the chosen language, for Android before 13. */
    fun wrap(context: Context): Context {
        if (Build.VERSION.SDK_INT >= 33) return context
        val code = chosen(context)
        if (code.isEmpty()) return context
        val locale = Locale.forLanguageTag(code)
        Locale.setDefault(locale)
        val configuration = Configuration(context.resources.configuration)
        configuration.setLocales(LocaleList(locale))
        configuration.setLayoutDirection(locale)
        return context.createConfigurationContext(configuration)
    }

    /** Reads the catalog for the context's language. True when the language changed. */
    fun load(context: Context): Boolean {
        val locales = context.resources.configuration.locales
        val code = L10n.pick((0 until locales.size()).map { locales[it].toLanguageTag() })
        val changed = code != L10n.language
        L10n.load(code, catalog(context, code))
        return changed
    }

    fun catalog(context: Context, code: String): String? =
        runCatching { context.assets.open("locales/$code.json").use { it.readBytes().decodeToString() } }.getOrNull()
}
