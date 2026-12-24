package surf.melon.mobile.settings

import android.content.Context
import android.os.Build
import android.provider.Settings
import android.util.Base64
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import surf.melon.mobile.BuildConfig
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.Melon
import surf.melon.mobile.core.params

/**
 * What Swift asks of this feature: the platform pieces MelonKit runs on (Platform/PlatformSetup.swift). Everything
 * answered synchronously is needed while the library starts.
 */
fun installSettingsHost(context: Context) {
    val secrets = SecureStore(context)
    Host.onSync("secure.get") { account -> secrets.get(String(account)) }
    Host.onSync("secure.set") { payload ->
        val p = Melon.json.parseToJsonElement(String(payload)).jsonObject
        secrets.set(
            p["account"]!!.jsonPrimitive.content,
            p["value"]?.jsonPrimitive?.contentOrNull?.let { Base64.decode(it, Base64.DEFAULT) },
        )
        null
    }
    Host.onSync("device.name") {
        val model = if (Build.MODEL.startsWith(Build.MANUFACTURER, true)) Build.MODEL
        else "${Build.MANUFACTURER.replaceFirstChar(Char::uppercase)} ${Build.MODEL}"
        (Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() } ?: model).toByteArray()
    }
    Host.onSync("cloud.config") {
        params("url" to BuildConfig.CLOUD_URL, "key" to BuildConfig.CLOUD_BUILD_KEY, "version" to "android-${BuildConfig.VERSION_NAME}")
            .toString().toByteArray()
    }
    installHttp()
    installLiveSocket()
    installConnectivity(context)
    Discovery(context).install()
    Badge.install(context)
}
