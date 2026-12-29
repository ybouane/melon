package surf.melon.mobile.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlin.math.abs

/**
 * Translations (docs/I18N.md). The English text is the key in the shared catalogs (packages/i18n/locales/<code>.json,
 * shipped as assets/locales); anything missing shows in English. The Swift half reads the same catalog (MelonKit L10n).
 */
object L10n {
    /** Each under its own name, as the Language setting lists them. */
    val languages = listOf(
        "en" to "English", "fr" to "Français", "es" to "Español", "pt-BR" to "Português (Brasil)", "de" to "Deutsch",
        "ru" to "Русский", "zh-Hans" to "简体中文", "ja" to "日本語", "ar" to "العربية",
    )

    var language = "en"
        private set
    private var entries: Map<String, Any> = emptyMap()

    /** The first of these preferences that Melon speaks. */
    fun pick(preferred: List<String>): String {
        for (tag in preferred) {
            val parts = tag.lowercase().split('-', '_')
            when (val base = parts[0]) {
                // Only Simplified Chinese: a Traditional reader is better served by their next preference.
                "zh" -> if (parts.drop(1).none { it in listOf("hant", "tw", "hk", "mo") }) return "zh-Hans"
                "pt" -> return "pt-BR"
                else -> languages.firstOrNull { it.first == base }?.let { return it.first }
            }
        }
        return "en"
    }

    fun load(code: String, catalog: String?) {
        language = code
        val root = catalog?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
        entries = root?.mapNotNull { (key, value) ->
            val entry: Any? = when (value) {
                is JsonPrimitive -> value.contentOrNull
                is JsonObject -> value.mapValues { (it.value as? JsonPrimitive)?.contentOrNull.orEmpty() }
                else -> null
            }
            entry?.let { key to it }
        }?.toMap().orEmpty()
    }

    private val placeholder = Regex("\\{(\\w+)\\}")

    internal fun fill(text: String, values: Map<String, Any?>): String =
        if (values.isEmpty()) text
        else placeholder.replace(text) { m -> if (m.groupValues[1] in values) values[m.groupValues[1]].toString() else m.value }

    /** The CLDR plural category of a whole number in one of Melon's languages. */
    internal fun category(count: Long, language: String): String {
        val n = abs(count)
        val ten = n % 10
        val hundred = n % 100
        return when (language) {
            "zh-Hans", "ja" -> "other"
            "fr", "pt-BR" -> if (n < 2) "one" else "other"
            "ru" -> if (ten == 1L && hundred != 11L) "one" else if (ten in 2..4 && hundred !in 12..14) "few" else "many"
            "ar" -> when {
                n == 0L -> "zero"
                n == 1L -> "one"
                n == 2L -> "two"
                hundred in 3..10 -> "few"
                hundred >= 11 -> "many"
                else -> "other"
            }
            else -> if (n == 1L) "one" else "other"
        }
    }

    internal fun text(english: String, values: Map<String, Any?>): String =
        fill(entries[english] as? String ?: english, values)

    internal fun plural(count: Long, one: String, other: String, values: Map<String, Any?>): String {
        val all = if ("count" in values) values else values + ("count" to count)
        val forms = entries[other] as? Map<*, *>
        val form = forms?.let { it[category(count, language)] ?: it["other"] } as? String
        return fill(form ?: if (count == 1L) one else other, all)
    }
}

/** `tr("Open {name}", "name" to name)`. */
fun tr(english: String, vararg values: Pair<String, Any?>): String = L10n.text(english, values.toMap())

/** `trn(count, "{count} tab", "{count} tabs")`: the English plural text is the key. */
fun trn(count: Number, one: String, other: String, vararg values: Pair<String, Any?>): String =
    L10n.plural(count.toLong(), one, other, values.toMap())
