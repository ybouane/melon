package surf.melon.mobile

import android.os.Bundle
import android.system.Os
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme

/** The trial app: pair with a Melon Server, stream a terminal and an agent conversation. */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // Demo and test switches, as the iPhone app reads them from its environment.
        intent.extras?.keySet()?.filter { it.startsWith("MELON_") }?.forEach { Os.setenv(it, intent.extras?.get(it).toString(), true) }
        if (!started) {
            started = true
            Native.start(filesDir.absolutePath)
            Native.listener = { kind, payload -> state.receive(kind, payload) }
            intent.getStringExtra("link")?.let { state.link = it; state.autoRun = intent.getStringExtra("run"); state.autoInput = intent.getStringExtra("input"); state.pair() }
            if (intent.getStringExtra("run") == "demoAgent") state.demoAgent()
        }
        Log.i("MelonTrial", "up")
        setContent {
            MaterialTheme(colorScheme = if (isSystemInDarkTheme()) darkColorScheme() else lightColorScheme()) { Trial(state) }
        }
    }

    companion object {
        private var started = false
        val state = TrialState()
    }
}
