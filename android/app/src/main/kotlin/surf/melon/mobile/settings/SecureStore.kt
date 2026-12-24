package surf.melon.mobile.settings

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Base64
import android.util.Log
import java.io.File
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * MelonKit's secrets (device keys, cloud tokens, pairings, the sync keyring, passwords), one file each, encrypted with an
 * AES-GCM key that never leaves the Android Keystore. Like the iPhone's "this device only" Keychain items: nothing here
 * is backed up (allowBackup is off) and the key cannot be copied to another device. Callable from any thread.
 */
internal class SecureStore(context: Context) {
    private val dir = File(context.filesDir, "secure")
    /** Where builds before the Keystore kept them, in the clear: moved in on first use. */
    private val legacy = File(context.filesDir, "MelonKit/mock-keychain")
    private val unreadable = HashSet<String>()

    private fun file(account: String) =
        File(dir, Base64.encodeToString(account.toByteArray(), Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING))

    private val key: SecretKey by lazy {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(ALIAS, null) as SecretKey?) ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256).build(),
            )
            generateKey()
        }
    }

    @Synchronized fun get(account: String): ByteArray? {
        val file = file(account)
        if (!file.exists()) {
            val old = File(legacy, account)
            if (!old.isFile) return null
            val value = old.readBytes()
            set(account, value)
            old.delete()
            return value
        }
        repeat(3) { attempt ->
            try {
                val data = AtomicFile(file).readFully()
                val iv = data[0].toInt()
                val cipher = Cipher.getInstance(TRANSFORM)
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, data, 1, iv))
                cipher.updateAAD(account.toByteArray())
                return cipher.doFinal(data, 1 + iv, data.size - 1 - iv).also { unreadable.remove(account) }
            } catch (e: Exception) {
                Log.e("Melon", "a stored secret can't be read (try ${attempt + 1}): ${e.javaClass.simpleName}")
                if (e is AEADBadTagException) { unreadable.add(account); return null }
            }
        }
        unreadable.add(account)
        return null
    }

    @Synchronized fun set(account: String, value: ByteArray?) {
        val file = file(account)
        File(legacy, account).delete()
        if (value == null) {
            AtomicFile(file).delete()
            return
        }
        dir.mkdirs()
        // Never write over something that couldn't be read: it may be readable again later.
        if (unreadable.remove(account) && file.exists()) file.renameTo(File(dir, file.name + ".unreadable"))
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(account.toByteArray())
        val sealed = cipher.doFinal(value)
        val atomic = AtomicFile(file)
        val out = atomic.startWrite()
        try {
            out.write(cipher.iv.size)
            out.write(cipher.iv)
            out.write(sealed)
            atomic.finishWrite(out)
        } catch (e: Exception) {
            atomic.failWrite(out)
            throw e
        }
    }

    private companion object {
        const val ALIAS = "surf.melon.mobile.secure"
        const val TRANSFORM = "AES/GCM/NoPadding"
    }
}
