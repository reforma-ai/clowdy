package app.clowdy.mobile

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

@CapacitorPlugin(name = "ClowdyWebOta")
class ClowdyWebOtaPlugin : Plugin() {
    private val executor = Executors.newSingleThreadExecutor()
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(5, TimeUnit.MINUTES).build()
    private val manager get() = WebOtaManager.from(context)
    private val enabled get() = BuildConfig.CLOWDY_OTA_PUBLIC_KEY.isNotBlank()
    private val canSelectDev get() = BuildConfig.CLOWDY_DEV_OTA_PUBLIC_KEY.isNotBlank()

    private fun result(vararg values: Pair<String, Any?>) = JSObject().apply {
        values.forEach { (key, value) -> put(key, value ?: JSONObject.NULL) }
    }

    private fun state(): JSObject {
        val state = manager.runningState()
        return result("enabled" to enabled, "channel" to state.channel, "shellVersion" to BuildConfig.CLOWDY_SHELL_VERSION,
            "activeVersion" to state.activeVersion, "activeChannel" to state.activeChannel,
            "usingOta" to (state.activePath != null), "canSelectDev" to canSelectDev,
            "readyVersion" to state.readyVersion, "readyChannel" to state.readyChannel, "lastError" to state.lastError)
    }

    private fun task(call: PluginCall, background: Boolean = false, block: () -> Unit) {
        if (background && !checking.compareAndSet(false, true)) {
            call.reject("A web update check is already running")
            return
        }
        val work = Runnable {
            try { block() } catch (error: Exception) {
                val message = error.message?.trimEnd('.') ?: "Could not install the web update"
                runCatching { manager.error(message) }
                call.reject(message)
            } finally { if (background) checking.set(false) }
        }
        if (!background) work.run() else try { executor.execute(work) } catch (_: Exception) {
            checking.set(false)
            call.reject("The web update service is unavailable")
        }
    }

    private fun success(call: PluginCall, result: JSObject) {
        manager.success()
        call.resolve(result)
    }

    @PluginMethod
    fun getState(call: PluginCall) = task(call) { call.resolve(state()) }

    @PluginMethod
    fun setChannel(call: PluginCall) = task(call) {
        val channel = requireNotNull(call.getString("channel")) { "Missing OTA channel" }
        require(channel != "dev" || canSelectDev) { "Canary web updates are unavailable in this build" }
        manager.changeChannel(channel)
        call.resolve(state())
    }

    /** Redirects are followed manually so no request is ever sent to an untrusted origin. */
    private fun fetch(initial: HttpUrl, allowMissing: Boolean = false): Response {
        var url = initial
        repeat(6) {
            require(allowed(url)) { "Untrusted OTA download origin" }
            val response = client.newCall(Request.Builder().url(url).build()).execute()
            if (response.code in setOf(301, 302, 303, 307, 308)) {
                val next = response.header("Location")
                response.close()
                url = next?.let { url.resolve(it) } ?: error("Invalid OTA redirect")
            } else {
                if (!response.isSuccessful && !(allowMissing && response.code == 404)) {
                    val code = response.code
                    response.close()
                    error("Could not download the web update (HTTP $code)")
                }
                return response
            }
        }
        error("Too many OTA redirects")
    }

    @PluginMethod
    fun checkAndInstall(call: PluginCall) = task(call, background = true) {
        if (!enabled) { success(call, result("status" to "disabled")); return@task }
        val revision = WebOtaManager.channelRevision.get()
        val before = manager.state()
        val running = manager.runningState()
        val channel = call.getString("channel") ?: before.channel
        require(channel in setOf("stable", "dev") && (channel != "dev" || canSelectDev)) { "OTA channel is unavailable" }
        val key = if (channel == "dev") BuildConfig.CLOWDY_DEV_OTA_PUBLIC_KEY else BuildConfig.CLOWDY_OTA_PUBLIC_KEY
        val tag = if (channel == "dev") "mobile-ota-dev" else "mobile-ota"
        val base = "https://github.com/reforma-ai/clowdy/releases/download/$tag/"
        val envelope = fetch(Request.Builder().url(base + "manifest.json").build().url, allowMissing = true).use { response ->
            missingManifest(response.code, channel, running.activeVersion)?.let {
                success(call, it)
                return@task
            }
            val input = checkNotNull(response.body) { "Missing OTA manifest" }.byteStream()
            val output = ByteArrayOutputStream()
            input.use {
                val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    require(output.size() + count <= 2 * 1024 * 1024) { "OTA manifest is too large" }
                    output.write(buffer, 0, count)
                }
            }
            JSONObject(output.toString("UTF-8"))
        }
        val body = envelope.getString("body")
        WebOtaCrypto.verify(body, envelope.getString("signature"), key)
        val manifest = WebOtaManifest.parse(body, channel)
        if (WebOtaManifest.compareShell(manifest.minShell, BuildConfig.CLOWDY_SHELL_VERSION) > 0) {
            success(call, result("status" to "shell-update-required", "channel" to channel,
                "version" to manifest.version, "minShell" to manifest.minShell))
            return@task
        }
        val floor = manager.versionFloor(channel, call.getBoolean("allowDowngrade", false) == true)
        if (floor != null && manifest.version <= floor) {
            success(call, result("status" to "current", "channel" to channel, "version" to floor))
            return@task
        }
        if (before.readyVersion == manifest.version && before.readyChannel == channel) {
            success(call, result("status" to "ready", "channel" to channel, "version" to manifest.version))
            return@task
        }
        if (manager.cancelReadyIfRunning(channel, manifest.version)) {
            success(call, result("status" to "current", "channel" to channel, "version" to running.activeVersion))
            return@task
        }
        if (!WebOtaManifest.shouldInstall(manifest.version, channel, running.activeVersion, running.activeChannel,
                call.getBoolean("allowDowngrade", false) == true, before.blocked)) {
            success(call, result("status" to "current", "channel" to channel, "version" to running.activeVersion))
            return@task
        }
        check(before.pendingVersion == null || before.readyVersion != null) { "Confirm or roll back the current web update first" }
        val root = manager.root
        check(root.isDirectory || root.mkdirs()) { "Could not create OTA storage" }
        val archive = File(root, "download.zip")
        val staging = File(root, "staging")
        try {
            staging.deleteRecursively()
            if (manager.reuse(manifest, body, staging)) {
                manager.activate(staging, manifest, body, revision)
                success(call, result("status" to "ready", "channel" to channel, "version" to manifest.version))
                return@task
            }
            fetch(Request.Builder().url(base + manifest.archiveName).build().url).use { response ->
                val responseBody = checkNotNull(response.body) { "Missing OTA archive" }
                require(responseBody.contentLength() < 0 || responseBody.contentLength() == manifest.archive.size) {
                    "OTA archive size mismatch"
                }
                responseBody.byteStream().use { WebOtaZip.saveVerified(it, archive, manifest.archive) }
            }
            WebOtaZip.extract(archive, staging, manifest)
            manager.activate(staging, manifest, body, revision)
            success(call, result("status" to "ready", "channel" to channel, "version" to manifest.version))
        } finally {
            archive.delete()
            staging.deleteRecursively()
        }
    }

    @PluginMethod
    fun applyUpdate(call: PluginCall) {
        val path = try {
            manager.applied()
        } catch (error: Exception) {
            call.reject(error.message ?: "Could not apply the web update")
            return
        }
        activity.runOnUiThread {
            try {
                if (path != null) bridge.setServerBasePath(path) else bridge.setServerAssetPath("public")
                call.resolve()
            } catch (error: Exception) { call.reject(error.message ?: "Could not apply the web update") }
        }
    }

    @PluginMethod
    fun confirmBoot(call: PluginCall) {
        // Boot confirmation must never queue behind a network download.
        try {
            manager.confirmBoot(bridge.serverBasePath)
            call.resolve()
        } catch (error: Exception) { call.reject(error.message ?: "Could not confirm web startup") }
    }

    override fun handleOnDestroy() {
        executor.shutdownNow()
        client.dispatcher.cancelAll()
        client.connectionPool.evictAll()
    }

    companion object {
        private val checking = AtomicBoolean(false)
        internal fun missingManifest(code: Int, channel: String, activeVersion: Long?): JSObject? =
            if (code == 404) JSObject().apply {
                put("status", "current")
                put("channel", channel)
                put("version", activeVersion ?: JSONObject.NULL)
            } else null

        internal fun allowed(url: HttpUrl): Boolean = url.scheme == "https" && url.port == 443 &&
            url.username.isEmpty() && url.password.isEmpty() && url.host in setOf(
                "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com")
    }
}
