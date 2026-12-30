package app.clowdy.mobile

import android.Manifest
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

@CapacitorPlugin(name = "ClowdyUpdates")
class ClowdyUpdatesPlugin : Plugin() {
    private val client = OkHttpClient.Builder()
        .followSslRedirects(false)
        .callTimeout(5, TimeUnit.MINUTES)
        .build()
    private val activeDownload = AtomicReference<Call?>()

    private val isNightly: Boolean get() = context.packageName == "app.clowdy.mobile.nightly"

    private data class Update(val version: String, val versionCode: Int, val sha256: String, val size: Long)

    @PluginMethod
    fun getInfo(call: PluginCall) {
        try {
            val installed = installedPackage(PackageManager.GET_PERMISSIONS)
            call.resolve(JSObject().apply {
                put("enabled", installed.updatesEnabled())
                put("version", installed.versionName)
                put("versionCode", installed.buildNumber())
                put("channel", if (isNightly) "nightly" else "stable")
            })
        } catch (error: Exception) {
            call.reject(error.message ?: "Could not read the installed app version")
        }
    }

    @PluginMethod
    fun install(pluginCall: PluginCall) {
        try {
            val installed = installedPackage(PackageManager.GET_PERMISSIONS or signingFlags)
            check(installed.updatesEnabled()) { "APK updates are unavailable in this build" }
            val update = requestedUpdate(pluginCall, installed)
            if (!context.packageManager.canRequestPackageInstalls()) {
                activity.runOnUiThread {
                    try {
                        openInstallPermission()
                        pluginCall.resolve(status("permission"))
                    } catch (error: Exception) {
                        pluginCall.reject(error.message ?: "Could not open Android's installation settings")
                    }
                }
                return
            }
            val releaseTag = if (isNightly) "mobile-nightly" else "mobile"
            val apkUrl = "https://github.com/reforma-ai/clowdy/releases/download/$releaseTag/Clowdy-${update.version}-android.apk"
            val download = client.newCall(Request.Builder().url(apkUrl).build())
            check(activeDownload.compareAndSet(null, download)) { "An update is already downloading" }
            download.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    activeDownload.compareAndSet(call, null)
                    pluginCall.reject(e.message ?: "Could not download the update")
                }

                override fun onResponse(call: Call, response: Response) {
                    val apk = try {
                        response.use { saveUpdate(it, update, installed) }
                    } catch (error: Exception) {
                        activeDownload.compareAndSet(call, null)
                        pluginCall.reject(error.message ?: "Could not verify the update")
                        return
                    }
                    activity.runOnUiThread {
                        try {
                            check(activeDownload.get() === call) { "The update was canceled" }
                            if (!context.packageManager.canRequestPackageInstalls()) {
                                apk.delete()
                                openInstallPermission()
                                pluginCall.resolve(status("permission"))
                            } else {
                                openInstaller(apk)
                                pluginCall.resolve(status("installer"))
                            }
                        } catch (error: Exception) {
                            apk.delete()
                            pluginCall.reject(error.message ?: "Could not open Android's installer")
                        } finally {
                            activeDownload.compareAndSet(call, null)
                        }
                    }
                }
            })
        } catch (error: Exception) {
            pluginCall.reject(error.message ?: "Could not start the update")
        }
    }

    private fun requestedUpdate(call: PluginCall, installed: PackageInfo): Update {
        val version = requireNotNull(call.getString("version")) { "Missing APK version" }
        val versionCode = requireNotNull(call.getInt("versionCode")) { "Missing APK build number" }
        val sha256 = requireNotNull(call.getString("sha256")) { "Missing APK checksum" }
        val size = requireNotNull(call.getInt("size")) { "Missing APK size" }.toLong()
        require(VERSION.matches(version) && versionCode > installed.buildNumber()) { "Expected a newer APK version" }
        require(SHA256.matches(sha256) && size in 1..MAX_APK_SIZE) { "Invalid APK metadata" }
        return Update(version, versionCode, sha256, size)
    }

    private fun saveUpdate(response: Response, update: Update, installed: PackageInfo): File {
        check(response.isSuccessful) { "Could not download the update (HTTP ${response.code})" }
        val body = checkNotNull(response.body) { "The update download is empty" }
        val length = body.contentLength()
        check(length < 0 || length == update.size) { "The APK size does not match the release" }

        val cache = File(context.cacheDir, "updates")
        check(cache.isDirectory || cache.mkdirs()) { "Could not create the update cache" }
        cache.listFiles()?.forEach { it.delete() }
        val target = File.createTempFile("clowdy-", ".apk", cache)
        try {
            verifyDownload(body, target, update)
            verifyPackage(target, update, installed)
            return target
        } catch (error: Exception) {
            target.delete()
            throw error
        }
    }

    private fun verifyDownload(body: ResponseBody, target: File, update: Update) {
        val digest = MessageDigest.getInstance("SHA-256")
        var received = 0L
        body.byteStream().use { input ->
            target.outputStream().buffered().use { output ->
                val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    received += count
                    check(received <= update.size) { "The APK exceeds the published size" }
                    digest.update(buffer, 0, count)
                    output.write(buffer, 0, count)
                }
            }
        }
        check(received == update.size) { "The APK download was incomplete" }
        val hash = digest.digest().joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }
        check(hash == update.sha256) { "The APK checksum does not match the release" }
    }

    @Suppress("DEPRECATION")
    private fun verifyPackage(apk: File, update: Update, installed: PackageInfo) {
        val downloaded = checkNotNull(context.packageManager.getPackageArchiveInfo(apk.absolutePath, signingFlags)) {
            "The APK is not a valid Android package"
        }
        check(downloaded.packageName == installed.packageName && downloaded.versionName == update.version &&
            downloaded.buildNumber() == update.versionCode.toLong()) { "The APK package or version is incorrect" }
        val signers = installed.signers()
        check(signers.isNotEmpty() && downloaded.signers() == signers) { "The APK has a different signing certificate" }
    }

    private fun openInstallPermission() {
        requireForegroundActivity()
        activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.fromParts("package", context.packageName, null)))
    }

    @Suppress("DEPRECATION")
    private fun openInstaller(apk: File) {
        requireForegroundActivity()
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
        val intent = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val installer = context.packageManager.queryIntentActivities(
            intent, PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_SYSTEM_ONLY
        ).firstOrNull()?.activityInfo ?: error("Android's APK installer is unavailable")
        activity.startActivity(intent.setComponent(ComponentName(installer.packageName, installer.name)))
    }

    private fun requireForegroundActivity() {
        check(!activity.isFinishing && activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            "Return to Clowdy and try the update again"
        }
    }

    @Suppress("DEPRECATION")
    private fun installedPackage(flags: Int): PackageInfo = context.packageManager.getPackageInfo(context.packageName, flags)

    private fun PackageInfo.updatesEnabled(): Boolean =
        requestedPermissions?.contains(Manifest.permission.REQUEST_INSTALL_PACKAGES) == true

    @Suppress("DEPRECATION")
    private fun PackageInfo.buildNumber(): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) longVersionCode else versionCode.toLong()

    @Suppress("DEPRECATION")
    private fun PackageInfo.signers(): Set<Signature> =
        (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) signingInfo?.apkContentsSigners else signatures)
            ?.toSet().orEmpty()

    private val signingFlags: Int
        @Suppress("DEPRECATION") get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            PackageManager.GET_SIGNATURES
        }

    private fun status(status: String) = JSObject().put("status", status)

    override fun handleOnDestroy() {
        activeDownload.getAndSet(null)?.cancel()
        client.connectionPool.evictAll()
    }

    companion object {
        private val VERSION = Regex("[0-9]+\\.[0-9]+\\.[0-9]+")
        private val SHA256 = Regex("[a-f0-9]{64}")
        private const val MAX_APK_SIZE = 512L * 1024 * 1024
    }
}
