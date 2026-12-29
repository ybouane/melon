package surf.melon.mobile.core

import org.junit.Assert.assertEquals
import org.junit.Test

class L10nTest {
    @Test
    fun picksTheFirstLanguageMelonSpeaks() {
        assertEquals("fr", L10n.pick(listOf("nl-BE", "fr-BE", "en-US")))
        assertEquals("ja", L10n.pick(listOf("zh-Hant-TW", "ja-JP")))
        assertEquals("zh-Hans", L10n.pick(listOf("zh-CN")))
        assertEquals("pt-BR", L10n.pick(listOf("pt-PT")))
        assertEquals("en", L10n.pick(listOf("sv")))
    }

    @Test
    fun fillsPlaceholdersPluralsAndFallsBack() {
        L10n.load("ru", """{"Open {name}": "Открыть {name}", "{count} tabs": {"one": "{count} вкладка", "few": "{count} вкладки", "many": "{count} вкладок"}}""")
        assertEquals("Открыть {x}", tr("Open {name}", "name" to "{x}"))
        assertEquals("Close A", tr("Close {name}", "name" to "A"))
        assertEquals(listOf("1 вкладка", "3 вкладки", "5 вкладок", "11 вкладок", "21 вкладка"), listOf(1, 3, 5, 11, 21).map { trn(it, "{count} tab", "{count} tabs") })
        L10n.load("en", null)
        assertEquals("1 tab", trn(1, "{count} tab", "{count} tabs"))
    }
}
