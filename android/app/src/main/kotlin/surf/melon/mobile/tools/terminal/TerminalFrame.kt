package surf.melon.mobile.tools.terminal

import java.nio.ByteBuffer

/** One run of cells painted the same way. Colors are ARGB; [bg] 0 is none. */
class TerminalRun(val col: Int, val cells: Int, val fg: Int, val bg: Int, val flags: Int, val text: String) {
    val bold get() = flags and 1 != 0
    val italic get() = flags and 2 != 0
    val underline get() = flags and 4 != 0
    val strike get() = flags and 8 != 0
}

/**
 * The visible lines, as `TerminalTab.frame` writes them (native/Sources/MelonAndroid/Features/TerminalFeature.swift).
 * Sizes are in dp. [lines] starts at line [first] of the scrollback and screen together.
 */
class TerminalFrame(bytes: ByteArray) {
    private val buffer = ByteBuffer.wrap(bytes)
    val fontSize = buffer.float
    val lineHeight = buffer.float
    val scrollTop = buffer.float
    val lineCount = buffer.int
    val cols = buffer.int
    val first = buffer.int
    private val count = buffer.int
    val cursorLine = buffer.int
    val cursorCol = buffer.int
    val cursorVisible = buffer.get().toInt() != 0
    val selStartLine = buffer.int
    val selStartCol = buffer.int
    val selEndLine = buffer.int
    val selEndCol = buffer.int
    val hasSelection get() = selStartLine >= 0

    val lines: List<List<TerminalRun>> = List(count) {
        List(buffer.short.toInt() and 0xFFFF) {
            val col = buffer.short.toInt() and 0xFFFF
            val cells = buffer.short.toInt() and 0xFFFF
            val fg = buffer.int
            val bg = buffer.int
            val flags = buffer.get().toInt()
            val length = buffer.short.toInt() and 0xFFFF
            val text = String(buffer.array(), buffer.position(), length, Charsets.UTF_8)
            buffer.position(buffer.position() + length)
            TerminalRun(col, cells, fg, bg, flags, text)
        }
    }
}
