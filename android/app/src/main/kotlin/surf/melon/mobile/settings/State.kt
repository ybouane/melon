package surf.melon.mobile.settings

import kotlinx.serialization.Serializable
import surf.melon.mobile.core.ThemeState
import surf.melon.mobile.core.tr

// The topics of native/Sources/MelonAndroid/Features: Settings, Server, SpaceSettings, Account and Pair.

@Serializable
internal data class StatusState(
    /** "green", "amber", "red" or "none". */
    val color: String,
    val connecting: Boolean,
    val connected: Boolean,
    val label: String,
    val route: String? = null,
    val accessibility: String,
)

@Serializable
internal data class ServerRowState(val id: String, val name: String, val keyChanged: Boolean, val status: StatusState? = null)

@Serializable
internal data class SettingsState(
    val account: String,
    val sync: String,
    val passwords: Int? = null,
    val servers: List<ServerRowState>,
    val accountServers: List<ServerRowState>,
    val engine: String,
    val engines: List<Engine>,
    val suggestions: Boolean,
    val tint: Boolean,
    val autoArchive: Boolean,
    val spaceName: String,
    val demo: Boolean,
) {
    @Serializable data class Engine(val id: String, val title: String)
}

@Serializable
internal data class ServerState(
    val exists: Boolean,
    val name: String = tr("Server"),
    val keyChanged: Boolean = false,
    val needsPairing: Boolean = false,
    val status: StatusState? = null,
    val routeSummary: String? = null,
    val fingerprint: String? = null,
    val offline: String? = null,
    val routes: List<Route> = emptyList(),
    val addresses: List<Address> = emptyList(),
) {
    @Serializable
    data class Route(val url: String, val name: String, val symbol: String, val detail: String, val state: String, val stateKind: String)
    @Serializable data class Address(val url: String, val symbol: String, val source: String)
}

@Serializable
internal data class SpaceSettingsState(
    val exists: Boolean,
    val name: String = "",
    val icon: String? = null,
    val image: String? = null,
    val theme: ThemeState? = null,
    val placeTitle: String = "",
    val identityFooter: String = "",
    val kindTitle: String = "",
    val kindSymbol: String = "",
    val runsOn: String? = null,
    val runsOnServer: Boolean = false,
    val runsOnDot: String? = null,
    val folder: String? = null,
    val sshHost: String? = null,
    val setUpFrom: String? = null,
    val locationFooter: String = "",
    val connection: Connection? = null,
    val access: Access? = null,
    val detached: Boolean = false,
    val sync: String = "",
    val syncFooter: String = "",
) {
    @Serializable
    data class Connection(
        val status: StatusState,
        val routeSummary: String? = null,
        val offline: String? = null,
        val connectTitle: String? = null,
        val serverId: String? = null,
        val footer: String,
    )
    @Serializable data class Access(val on: Boolean, val enabled: Boolean, val footer: String)
}

@Serializable
internal data class AccountState(val state: String, val email: String = "", val lastError: String? = null)

@Serializable
internal data class ApprovalState(
    val id: String,
    val name: String,
    val platform: String,
    val words: String,
    val unsigned: Boolean,
    val expiresAt: Long,
)

@Serializable
internal data class VaultState(
    val state: String,
    val summary: String = "",
    val words: List<String> = emptyList(),
    val codes: String? = null,
    val expiresAt: Long? = null,
    val declined: Boolean = false,
    val message: String? = null,
    val lastError: String? = null,
    val heldDeletes: Int = 0,
    val approvals: List<ApprovalState> = emptyList(),
    val pendingWords: List<String>? = null,
)

@Serializable
internal data class PasswordState(val id: String, val site: String, val username: String)

@Serializable
internal data class SecretState(val password: String? = null)

@Serializable
internal data class PairState(
    val phase: String,
    val serverName: String? = null,
    val link: String? = null,
    val addresses: List<String> = emptyList(),
    val words: String? = null,
    val fingerprint: String? = null,
    val expiresAt: Long? = null,
    val message: String? = null,
)

@Serializable
internal data class VaultPromptState(val askingAboutDeletes: Boolean, val heldDeletes: Int)
