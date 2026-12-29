package surf.melon.mobile.settings

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import kotlinx.coroutines.launch
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import surf.melon.mobile.MainActivity
import surf.melon.mobile.R
import surf.melon.mobile.core.Host
import surf.melon.mobile.core.tr
import surf.melon.mobile.core.trn

private const val CHANNEL = "agents"
private const val ID = 1

/**
 * The app icon's badge (iOS's AppIconBadge): agent sessions that wait for you or finished unseen. Android badges an icon
 * through a notification, so a silent one with that number is shown while the app is away. There are no push messages,
 * so, as on iPhone, the number stays as it was when the app left.
 */
internal object Badge {
    private var count = 0
    private var front = true
    private var asked = false

    fun install(context: Context) {
        Host.on("badge.set") { p ->
            count = p["count"]!!.jsonPrimitive.int
            if (count > 0 && !asked && Build.VERSION.SDK_INT >= 33) {
                asked = true
                Host.scope.launch { Permissions.request(Manifest.permission.POST_NOTIFICATIONS) }
            }
            show(context)
        }
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) { front = true; show(context) }
            override fun onStop(owner: LifecycleOwner) { front = false; show(context) }
        })
    }

    private fun show(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        if (front || count == 0) return manager.cancel(ID)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, tr("Agents"), NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(true) },
        )
        val open = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE,
        )
        val text = trn(count, "1 agent session is waiting for you or has finished", "{count} agent sessions are waiting for you or have finished")
        manager.notify(
            ID,
            Notification.Builder(context, CHANNEL).setSmallIcon(R.drawable.ic_notification).setContentTitle("Melon")
                .setContentText(text).setNumber(count).setBadgeIconType(Notification.BADGE_ICON_SMALL)
                .setOnlyAlertOnce(true).setAutoCancel(true).setContentIntent(open).build(),
        )
    }
}
