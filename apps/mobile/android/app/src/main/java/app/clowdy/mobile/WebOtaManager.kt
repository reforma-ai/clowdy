package app.clowdy.mobile

import android.content.Context
import android.content.SharedPreferences
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.security.MessageDigest
import java.util.UUID

internal data class WebOtaState(
    val channel: String = "stable",
    val lastShellVersion: String? = null,
    val lastVersionCode: Long = -1,
    val activePath: String? = null,
    val activeVersion: Long? = null,
    val activeChannel: String? = null,
    val previousPath: String? = null,
    val previousVersion: Long? = null,
    val previousChannel: String? = null,
    val pendingVersion: Long? = null,
    val pendingChannel: String? = null,
    val pendingAttempts: Int = 0,
    val blocked: Set<String> = emptySet(),
    val lastError: String? = null,
    val readyVersion: Long? = null,
    val readyChannel: String? = null
)

internal interface WebOtaStore {
    fun read(): WebOtaState
    fun write(state: WebOtaState)
}

private class WebOtaPreferences(private val prefs: SharedPreferences) : WebOtaStore {
    override fun read(): WebOtaState {
        fun text(key: String) = prefs.getString(key, null)
        fun version(key: String) = if (prefs.contains(key)) prefs.getLong(key, 0) else null
        return WebOtaState(
            text("channel") ?: "stable", text("lastShellVersion"), prefs.getLong("lastVersionCode", -1),
            text("activePath"), version("activeVersion"), text("activeChannel"),
            text("previousPath"), version("previousVersion"), text("previousChannel"),
            version("pendingVersion"), text("pendingChannel"), prefs.getInt("pendingAttempts", 0),
            prefs.getStringSet("blocked", emptySet())!!.toSet(), text("lastError"),
            version("readyVersion"), text("readyChannel")
        )
    }

    override fun write(state: WebOtaState) {
        val editor = prefs.edit().clear()
        fun text(key: String, value: String?) { if (value != null) editor.putString(key, value) }
        fun version(key: String, value: Long?) { if (value != null) editor.putLong(key, value) }
        text("channel", state.channel)
        text("lastShellVersion", state.lastShellVersion)
        editor.putLong("lastVersionCode", state.lastVersionCode)
        text("activePath", state.activePath)
        version("activeVersion", state.activeVersion)
        text("activeChannel", state.activeChannel)
        text("previousPath", state.previousPath)
        version("previousVersion", state.previousVersion)
        text("previousChannel", state.previousChannel)
        version("pendingVersion", state.pendingVersion)
        text("pendingChannel", state.pendingChannel)
        editor.putInt("pendingAttempts", state.pendingAttempts)
        editor.putStringSet("blocked", state.blocked)
        text("lastError", state.lastError)
        version("readyVersion", state.readyVersion)
        text("readyChannel", state.readyChannel)
        check(editor.commit()) { "Could not save OTA state" }
    }
}

/** All instances share the lock, including startup, plugin calls, and renderer crash callbacks. */
class WebOtaManager internal constructor(
    internal val root: File,
    private val store: WebOtaStore,
    internal val bundledWebVersion: Long = 0,
    private val syncCapacitor: (String?) -> Unit = {}
) {
    internal fun state(): WebOtaState = synchronized(lock) { store.read() }

    /** The persistent active pointer selects the next boot. A ready bundle has not replaced the running one yet. */
    internal fun runningState(): WebOtaState = synchronized(lock) {
        val state = store.read()
        if (state.readyVersion == null) state else state.copy(activePath = state.previousPath,
            activeVersion = state.previousVersion, activeChannel = state.previousChannel)
    }

    internal fun cancelReadyIfRunning(channel: String, version: Long): Boolean {
        val (cancelled, garbage) = synchronized(lock) {
            val running = runningState()
            if (running.activeChannel != channel || running.activeVersion != version) return@synchronized false to emptyList<File>()
            val state = store.read()
            if (state.readyVersion != null) {
                store.write(state.copy(activePath = state.previousPath, activeVersion = state.previousVersion,
                    activeChannel = state.previousChannel, previousPath = null, previousVersion = null,
                    previousChannel = null, pendingVersion = null, pendingChannel = null, pendingAttempts = 0,
                    readyVersion = null, readyChannel = null))
                syncCapacitor(store.read().activePath)
                return@synchronized true to stagePruneLocked()
            }
            true to emptyList()
        }
        deleteOutsideLock(garbage)
        return cancelled
    }

    internal fun changeChannel(channel: String) {
        val garbage = synchronized(lock) {
            require(channel in setOf("stable", "dev")) { "Invalid OTA channel" }
            channelRevision.incrementAndGet()
            val state = store.read()
            if (state.readyVersion != null && state.readyChannel != channel) {
                store.write(state.copy(activePath = state.previousPath, activeVersion = state.previousVersion,
                    activeChannel = state.previousChannel, previousPath = null, previousVersion = null,
                    previousChannel = null, pendingVersion = null, pendingChannel = null, pendingAttempts = 0,
                    readyVersion = null, readyChannel = null, channel = channel))
                syncCapacitor(store.read().activePath)
                stagePruneLocked()
            } else {
                store.write(state.copy(channel = channel))
                emptyList()
            }
        }
        deleteOutsideLock(garbage)
    }

    private fun validBundle(path: String?): Boolean {
        if (path == null) return false
        val file = File(path)
        return file.canonicalFile.parentFile == File(root, "bundles").canonicalFile &&
            file.isDirectory && File(file, "index.html").isFile
    }

    internal fun prepare(shellVersion: String, versionCode: Long) {
        val (deleteRoot, garbage) = synchronized(lock) {
            val old = store.read()
            if (old.lastShellVersion != shellVersion || old.lastVersionCode != versionCode) {
                // Persist bundled fallback before deleting anything referenced by the old state.
                store.write(WebOtaState(channel = old.channel, lastShellVersion = shellVersion, lastVersionCode = versionCode))
                syncCapacitor(null)
                return@synchronized true to emptyList<File>()
            }
            val stale = mutableListOf<File>()
            if (old.pendingVersion != null) {
                val next = old.copy(pendingAttempts = old.pendingAttempts + 1, readyVersion = null, readyChannel = null)
                store.write(next)
                if (next.pendingAttempts >= 2) stale += rollbackLocked("The web update did not finish starting")
            }
            if (store.read().activePath != null && !validBundle(store.read().activePath)) {
                stale += rollbackLocked("The web update files are missing")
            }
            syncCapacitor(store.read().activePath)
            stale += stagePruneLocked()
            false to stale
        }
        if (deleteRoot) {
            root.deleteRecursively()
        } else {
            // Interrupted downloads and extraction never become a boot candidate.
            File(root, "staging").deleteRecursively()
            File(root, "download.zip").delete()
            deleteOutsideLock(garbage)
            File(root, "trash").deleteRecursively()
        }
    }

    internal fun activate(staging: File, manifest: WebOtaManifest, body: String? = null, revision: Long? = null) {
        val garbage = synchronized(lock) {
            check(revision == null || revision == channelRevision.get()) { "The update channel changed during download" }
            val old = store.read()
            check(old.pendingVersion == null || old.readyVersion != null) { "Confirm or roll back the current web update first" }
            check("${manifest.channel}:${manifest.version}" !in old.blocked) { "This web update was blocked after a failed boot" }
            val bundles = File(root, "bundles")
            check(bundles.isDirectory || bundles.mkdirs()) { "Could not create OTA bundle directory" }
            val destination = File(bundles, "${manifest.channel}-${manifest.version}")
            val running = runningState()
            check(destination.absolutePath != running.activePath) { "This web update is already active" }
            val stale = mutableListOf<File>()
            // Switching back to a retained previous channel/version is valid. Move it aside before placing the verified staging.
            if (destination.exists()) {
                val moved = moveAsideLocked(destination)
                if (moved != null) stale += moved
                else check(destination.deleteRecursively()) { "Could not replace the previous OTA bundle" }
            }
            check(File(staging, "index.html").isFile) { "Missing OTA index" }
            Files.move(staging.toPath(), destination.toPath(), StandardCopyOption.ATOMIC_MOVE)
            // A crash between rename and this commit leaves only an unreferenced directory.
            store.write(old.copy(
                previousPath = running.activePath, previousVersion = running.activeVersion, previousChannel = running.activeChannel,
                activePath = destination.absolutePath, activeVersion = manifest.version, activeChannel = manifest.channel,
                pendingVersion = manifest.version, pendingChannel = manifest.channel, pendingAttempts = 0,
                readyVersion = manifest.version, readyChannel = manifest.channel, lastError = null
            ))
            if (body != null) {
                val metadata = File(root, "manifests/${manifest.channel}-${manifest.version}/manifest.json")
                metadata.parentFile!!.mkdirs()
                metadata.writeText(body)
            }
            stale += stagePruneLocked()
            stale
        }
        deleteOutsideLock(garbage)
    }

    /** Revalidate retained bytes against the freshly authenticated manifest before local reuse. */
    internal fun reuse(manifest: WebOtaManifest, body: String, staging: File): Boolean {
        val retained = File(root, "bundles/${manifest.channel}-${manifest.version}")
        val metadata = File(root, "manifests/${manifest.channel}-${manifest.version}/manifest.json")
        if (!metadata.isFile || metadata.readText() != body || !retained.isDirectory) return false
        return try {
            val files = retained.walkTopDown().filter { it != retained }.toList()
            require(files.none { Files.isSymbolicLink(it.toPath()) })
            require(files.filter { it.isFile }.map { it.relativeTo(retained).invariantSeparatorsPath }.toSet() == manifest.files.keys)
            manifest.files.forEach { (path, expected) ->
                val file = File(retained, path)
                require(file.length() == expected.size)
                val digest = MessageDigest.getInstance("SHA-256")
                file.inputStream().use { input ->
                    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                    while (true) { val n = input.read(buffer); if (n < 0) break; digest.update(buffer, 0, n) }
                }
                require(WebOtaZip.hex(digest.digest()) == expected.sha256)
            }
            require(retained.copyRecursively(staging, overwrite = false))
            true
        } catch (_: Exception) { staging.deleteRecursively(); false }
    }

    internal fun versionFloor(channel: String, allowDowngrade: Boolean): Long? {
        val running = runningState()
        return if (running.activeVersion == null && channel == "stable" && !allowDowngrade && bundledWebVersion > 0)
            bundledWebVersion else null
    }

    internal fun success() = synchronized(lock) { store.write(store.read().copy(lastError = null)) }

    internal fun prepareOnce(shellVersion: String, versionCode: Long, guard: AtomicBoolean) {
        if (guard.compareAndSet(false, true)) {
            try { prepare(shellVersion, versionCode) } catch (error: Exception) { guard.set(false); throw error }
        }
    }

    internal fun applied(): String? = synchronized(lock) {
        val state = store.read()
        // Count the in-process reload as the first trial boot, just like a native startup.
        store.write(state.copy(readyVersion = null, readyChannel = null,
            pendingAttempts = if (state.pendingVersion != null) maxOf(1, state.pendingAttempts) else 0))
        syncCapacitor(state.activePath)
        state.activePath
    }

    internal fun confirmBoot(loadedPath: String?) = synchronized(lock) {
        val state = store.read()
        // The old page may still be mounted after staging. It cannot confirm a bundle it has never loaded.
        if (state.pendingVersion != null && state.activePath == loadedPath && state.readyVersion == null) {
            store.write(state.copy(pendingVersion = null, pendingChannel = null, pendingAttempts = 0))
        }
    }

    internal fun rollbackIfPending(loadedPath: String?): Boolean {
        val (rolledBack, garbage) = synchronized(lock) {
            val state = store.read()
            if (state.pendingVersion == null || state.activePath != loadedPath) return@synchronized false to emptyList<File>()
            true to rollbackLocked("The web update renderer stopped before startup completed")
        }
        deleteOutsideLock(garbage)
        return rolledBack
    }

    private fun rollbackLocked(reason: String): List<File> {
        val old = store.read()
        val fallback = old.previousPath.takeIf { validBundle(it) }
        val blocked = if (old.pendingVersion != null) old.blocked + "${old.pendingChannel}:${old.pendingVersion}" else old.blocked
        store.write(old.copy(
            activePath = fallback, activeVersion = if (fallback != null) old.previousVersion else null,
            activeChannel = if (fallback != null) old.previousChannel else null,
            previousPath = null, previousVersion = null, previousChannel = null,
            pendingVersion = null, pendingChannel = null, pendingAttempts = 0,
            readyVersion = null, readyChannel = null, blocked = blocked, lastError = reason
        ))
        syncCapacitor(fallback)
        return stagePruneLocked()
    }

    internal fun error(message: String) = synchronized(lock) { store.write(store.read().copy(lastError = message)) }

    private fun moveAsideLocked(target: File): File? {
        val trash = File(root, "trash")
        if (!trash.isDirectory && !trash.mkdirs()) return null
        val destination = File(trash, UUID.randomUUID().toString())
        return runCatching {
            Files.move(target.toPath(), destination.toPath(), StandardCopyOption.ATOMIC_MOVE)
            destination
        }.getOrNull()
    }

    private fun stagePruneLocked(): List<File> {
        val state = store.read()
        val keep = setOfNotNull(state.activePath, state.previousPath)
        val stale = File(root, "bundles").listFiles()?.filter { it.absolutePath !in keep }.orEmpty()
        return stale.mapNotNull { entry ->
            moveAsideLocked(entry) ?: run { entry.deleteRecursively(); null }
        }
    }

    private fun deleteOutsideLock(entries: List<File>) {
        entries.forEach { it.deleteRecursively() }
    }

    companion object {
        internal val lock = Any()
        internal val preparedThisProcess = AtomicBoolean(false)
        internal val channelRevision = AtomicLong(0)

        internal fun from(context: Context): WebOtaManager = WebOtaManager(
            File(context.filesDir, "clowdy-ota"),
            WebOtaPreferences(context.getSharedPreferences("clowdy_web_ota_state", Context.MODE_PRIVATE)),
            BuildConfig.CLOWDY_BUNDLED_WEB_VERSION
        ) { path ->
            val editor = context.getSharedPreferences("CapWebViewSettings", Context.MODE_PRIVATE).edit()
            if (path != null) editor.putString("serverBasePath", path) else editor.remove("serverBasePath")
            check(editor.commit()) { "Could not select OTA startup path" }
        }

        @JvmStatic
        fun prepareOnStartup(context: Context, shellVersion: String, versionCode: Long) {
            from(context).prepareOnce(shellVersion, versionCode, preparedThisProcess)
        }

        @JvmStatic
        fun onRendererGone(context: Context, loadedPath: String?): Boolean {
            val rolledBack = from(context).rollbackIfPending(loadedPath)
            if (rolledBack) preparedThisProcess.set(false)
            return rolledBack
        }
    }
}
