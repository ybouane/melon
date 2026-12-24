package surf.melon.mobile.settings

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import java.net.Inet4Address
import java.net.InetAddress
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.contentOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params

private val main = Handler(Looper.getMainLooper())
private val client by lazy { OkHttpClient() }

private fun JsonObject.text(key: String) = this[key]?.jsonPrimitive?.contentOrNull
private fun JsonObject.headers() = this["headers"]?.jsonObject?.mapValues { it.value.jsonPrimitive.content }.orEmpty()

/** `HostHTTP` in Swift: one request for MelonKit (Melon Cloud, a server's /v2/hello). */
internal fun installHttp() {
    Host.onAsk("http.request") { p ->
        withContext(Dispatchers.IO) {
            val method = p.text("method") ?: "GET"
            val body = p.text("body")?.let { Base64.decode(it, Base64.DEFAULT) }
            val request = Request.Builder().url(p.text("url")!!)
            for ((name, value) in p.headers()) if (!name.equals("Content-Length", true)) request.header(name, value)
            val sends = method in listOf("POST", "PUT", "PATCH") || body != null
            request.method(method, if (sends) (body ?: ByteArray(0)).toRequestBody() else null)
            val timeout = p["timeoutMs"]?.jsonPrimitive?.int ?: 20_000
            client.newBuilder().callTimeout(timeout.toLong(), TimeUnit.MILLISECONDS).build().newCall(request.build()).execute().use { r ->
                // Swift looks headers up by their usual spelling.
                val headers = r.headers.names().associate { name ->
                    name.split('-').joinToString("-") { it.lowercase().replaceFirstChar(Char::uppercase) } to r.header(name).orEmpty()
                }
                params("status" to r.code, "headers" to headers, "body" to Base64.encodeToString(r.body.bytes(), Base64.NO_WRAP), "url" to r.request.url.toString())
            }
        }
    }
}

/** `LiveSocket` in Swift: Melon Cloud's signed-in WebSocket. */
internal fun installLiveSocket() {
    val sockets = HashMap<Int, WebSocket>()
    fun event(id: Int, kind: String, text: String? = null, code: Int? = null) =
        main.post { Melon.send("platform.live", params("id" to id, "kind" to kind, "text" to text, "code" to code)) }

    Host.on("live.open") { p ->
        val id = p["id"]!!.jsonPrimitive.int
        try {
            val request = Request.Builder().url(p.text("url")!!)
            for ((name, value) in p.headers()) request.header(name, value)
            sockets[id] = client.newBuilder().pingInterval(30, TimeUnit.SECONDS).build().newWebSocket(request.build(), object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) { event(id, "open") }
                override fun onMessage(webSocket: WebSocket, text: String) { event(id, "text", text) }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    event(id, "closed", reason, code)
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { event(id, "closed", t.javaClass.simpleName) }
            })
        } catch (e: IllegalArgumentException) {
            event(id, "closed", "Bad address")
        }
    }
    Host.on("live.shut") { p ->
        val id = p["id"]!!.jsonPrimitive.int
        sockets.remove(id)?.let { if (!it.close(1001, null)) it.cancel() }
    }
}

/** MelonKit re-probes its links and syncs when the default network changes (iOS's NWPathMonitor). */
internal fun installConnectivity(context: Context) {
    val manager = context.getSystemService(ConnectivityManager::class.java)
    fun report(online: Boolean) = Melon.send("platform.network", params("online" to online))
    // The callback says nothing when there is no network at all.
    if (manager.activeNetwork == null) main.post { report(false) }
    manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = report(true)
        override fun onLost(network: Network) = report(false)
    }, main)
}

/** Browses `_melon._tcp` while MelonKit asks, resolving each find to an address (`NsdSearch` in Swift). */
internal class Discovery(private val context: Context) {
    private val manager = context.getSystemService(NsdManager::class.java)
    private var listener: NsdManager.DiscoveryListener? = null
    private var wanted = false
    private val services = HashMap<String, Map<String, Any?>>()
    private val watches = HashMap<String, NsdManager.ServiceInfoCallback>()
    /** Below Android 14 only one resolve may run at a time. */
    private val queue = ArrayDeque<NsdServiceInfo>()
    private var resolving = false

    fun install() {
        Host.on("nearby.start") { start() }
        Host.on("nearby.stop") { stop() }
    }

    private fun publish() = Melon.send("platform.nearby", params("services" to services.values.toList()))

    private fun start() {
        wanted = true
        Host.scope.launch {
            // Refused: it silently finds nothing, as on iPhone.
            if (LocalNetwork.ensure() && wanted) browse()
        }
    }

    private fun browse() {
        if (listener != null) return
        val discovery = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                Log.w("Melon", "discovery failed to start: $errorCode")
                main.post { if (listener === this) listener = null }
            }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
            override fun onServiceFound(info: NsdServiceInfo) { main.post { if (listener === this) resolve(info) } }
            override fun onServiceLost(info: NsdServiceInfo) { main.post { if (listener === this) lost(info.serviceName) } }
        }
        listener = discovery
        runCatching { manager.discoverServices(TYPE, NsdManager.PROTOCOL_DNS_SD, discovery) }
            .onFailure { Log.w("Melon", "discovery: ${it.message}"); listener = null }
    }

    private fun stop() {
        wanted = false
        listener?.let { runCatching { manager.stopServiceDiscovery(it) } }
        listener = null
        if (Build.VERSION.SDK_INT >= 34) watches.values.forEach { runCatching { manager.unregisterServiceInfoCallback(it) } }
        watches.clear()
        queue.clear()
        services.clear()
    }

    private fun resolve(info: NsdServiceInfo) {
        if (Build.VERSION.SDK_INT >= 34) {
            if (info.serviceName in watches) return
            val callback = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {}
                override fun onServiceUpdated(updated: NsdServiceInfo) { if (watches[info.serviceName] === this) found(updated, updated.hostAddresses) }
                override fun onServiceLost() { if (watches[info.serviceName] === this) { services.remove(info.serviceName); publish() } }
                override fun onServiceInfoCallbackUnregistered() {}
            }
            watches[info.serviceName] = callback
            runCatching { manager.registerServiceInfoCallback(info, context.mainExecutor, callback) }
        } else {
            queue.add(info)
            resolveNext()
        }
    }

    @Suppress("DEPRECATION")
    private fun resolveNext() {
        if (resolving) return
        val next = queue.removeFirstOrNull() ?: return
        resolving = true
        val done = object : NsdManager.ResolveListener {
            override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) { main.post { resolving = false; resolveNext() } }
            override fun onServiceResolved(info: NsdServiceInfo) {
                main.post {
                    resolving = false
                    if (listener != null) found(info, listOfNotNull(info.host))
                    resolveNext()
                }
            }
        }
        runCatching { manager.resolveService(next, done) }.onFailure { resolving = false }
    }

    private fun found(info: NsdServiceInfo, addresses: List<InetAddress>) {
        fun txt(key: String) = info.attributes[key]?.decodeToString().orEmpty()
        // IPv4 first, as the iPhone resolves it.
        val address = addresses.firstOrNull { it is Inet4Address } ?: addresses.firstOrNull() ?: return
        val host = address.hostAddress ?: return
        services[info.serviceName] = mapOf("version" to txt("v"), "sid" to txt("sid"), "host" to host, "port" to info.port)
        publish()
    }

    private fun lost(name: String) {
        if (Build.VERSION.SDK_INT >= 34) watches.remove(name)?.let { runCatching { manager.unregisterServiceInfoCallback(it) } }
        if (services.remove(name) != null) publish()
    }

    private companion object { const val TYPE = "_melon._tcp" }
}
