package surf.melon.mobile.core

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** The Swift library (MelonKit and the app's models behind CBridge) and the sockets it borrows from OkHttp. */
object Native {
    init { System.loadLibrary("MelonAndroid") }

    /** Call once, on the UI thread: Swift's MainActor runs there. */
    external fun start(options: String)
    external fun command(kind: Int, id: Int, name: String, payload: ByteArray)
    /** A `Bridge.immediate` answer. UI thread only. */
    external fun query(name: String, payload: ByteArray): ByteArray?
    external fun socketOpened(id: Int)
    external fun socketFailed(id: Int, message: String)
    external fun socketData(id: Int, data: ByteArray, text: Boolean)
    external fun socketClosed(id: Int, code: Int, reason: String)

    /** Events arrive on the UI thread (they're emitted from the MainActor). */
    @JvmStatic fun onEvent(kind: Int, id: Int, name: String, payload: ByteArray) = Melon.receive(kind, id, name, payload)

    @JvmStatic fun onSync(name: String, payload: ByteArray): ByteArray? = Host.sync(name, payload)

    private val client = OkHttpClient()
    private val sockets = ConcurrentHashMap<Int, WebSocket>()

    @JvmStatic fun socketOpen(id: Int, url: String, protocol: String, timeoutMs: Int) {
        try {
            val request = Request.Builder().url(url)
            if (protocol.isNotEmpty()) request.header("Sec-WebSocket-Protocol", protocol)
            val client = client.newBuilder().connectTimeout(timeoutMs.toLong(), TimeUnit.MILLISECONDS).build()
            sockets[id] = client.newWebSocket(request.build(), object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) = socketOpened(id)
                override fun onMessage(webSocket: WebSocket, text: String) = socketData(id, text.toByteArray(), true)
                override fun onMessage(webSocket: WebSocket, bytes: ByteString) = socketData(id, bytes.toByteArray(), false)
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    sockets.remove(id)
                    socketClosed(id, code, reason)
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    sockets.remove(id)
                    socketFailed(id, "${t.javaClass.simpleName}: ${t.message}")
                }
            })
        } catch (e: IllegalArgumentException) {
            socketFailed(id, "Bad address: ${e.message}")
        }
    }

    @JvmStatic fun socketSend(id: Int, data: ByteArray): Boolean = sockets[id]?.send(data.toByteString()) ?: false

    @JvmStatic fun socketShut(id: Int, code: Int, reason: String) {
        val socket = sockets.remove(id) ?: return
        val valid = if (code in 1000..4999 && code !in 1004..1006 && code != 1015) code else 1000
        if (!socket.close(valid, reason.take(120))) socket.cancel()
    }
}
