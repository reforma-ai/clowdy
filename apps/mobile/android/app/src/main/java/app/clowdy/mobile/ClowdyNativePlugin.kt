package app.clowdy.mobile

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.capacitorjs.plugins.localnotifications.LocalNotificationManager
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.IOException
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.ProviderException
import java.security.Signature
import java.security.UnrecoverableKeyException
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Locale
import java.util.Collections
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Explicit backend transport. WebView fetch and WebSocket remain untouched. */
@CapacitorPlugin(name = "ClowdyNative")
class ClowdyNativePlugin : Plugin() {
    @PluginMethod
    fun showStatusNotification(call: PluginCall) {
        try {
            val id = call.getInt("id") ?: throw IllegalArgumentException("Missing notification ID")
            val extra = call.getObject("extra") ?: throw IllegalArgumentException("Missing notification target")
            val projectId = extra.getString("projectId") ?: throw IllegalArgumentException("Missing project ID")
            val chatId = extra.getString("chatId") ?: throw IllegalArgumentException("Missing chat ID")
            val title = required(call, "title")
            val body = required(call, "body")
            val kind = required(call, "kind")
            require(id >= 0 && projectId.isNotEmpty() && chatId.isNotEmpty() && StatusNotifications.dot(kind) != 0)
            val notification = JSObject().put("id", id).put("title", title).put("body", body).put("extra", extra)
            val tap = Intent(context, MainActivity::class.java).apply {
                action = Intent.ACTION_MAIN
                addCategory(Intent.CATEGORY_LAUNCHER)
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                data = Uri.Builder().scheme("clowdy-notification").authority("local").appendPath(chatId).build()
                putExtra(LocalNotificationManager.NOTIFICATION_INTENT_KEY, id)
                putExtra(LocalNotificationManager.ACTION_INTENT_KEY, "tap")
                putExtra(LocalNotificationManager.NOTIFICATION_OBJ_INTENT_KEY, notification.toString())
            }
            val extras = Bundle().apply {
                putString("projectId", projectId)
                putString("chatId", chatId)
                call.getString("machineId")?.let { putString("machineId", it) }
            }
            val eventId = call.getString("eventId")?.takeIf { it.isNotEmpty() && it.length <= 200 }
            StatusNotifications.show(context, title, body, kind, call.getString("space"),
                call.getBoolean("sound") == true, chatId, tap, extras, call.getString("machineId"),
                null, eventId, 0, true)
            call.resolve()
        } catch (error: Exception) {
            call.reject(error.message ?: "Invalid notification")
        }
    }

    @PluginMethod
    fun removeStatusNotification(call: PluginCall) {
        try {
            StatusNotifications.remove(context, call.getString("machineId"),
                Collections.singletonList(required(call, "chatId")), null)
            call.resolve()
        } catch (error: Exception) {
            call.reject(error.message ?: "Invalid notification target")
        }
    }

    @PluginMethod
    fun clearStatusNotifications(call: PluginCall) {
        StatusNotifications.clearConversationShortcuts(context)
        call.resolve()
    }

    @PluginMethod
    fun takePushSyncNeeded(call: PluginCall) {
        call.resolve(payload("needed" to StatusNotifications.takeSyncNeeded(context)))
    }

    private val iconCacheExecutor = Executors.newSingleThreadExecutor()

    private fun iconCacheKeys(call: PluginCall): List<String> {
        val array = call.getArray("keys") ?: throw IllegalArgumentException("Missing keys")
        require(array.length() in 1..SpaceNotificationIcons.MAX_KEYS_PER_CALL) { "Invalid keys" }
        return (0 until array.length()).mapNotNull { index ->
            array.optString(index, null)?.takeIf { it.isNotEmpty() && it.length <= 512 }
        }
    }

    @PluginMethod
    fun cacheSpaceIcon(call: PluginCall) {
        try {
            val keys = iconCacheKeys(call)
            val encoded = required(call, "pngBase64")
            require(encoded.length <= 240_000) { "Icon payload too large" }
            val pngBytes = bytes(encoded)
            require(SpaceNotificationIcons.isValidPng(pngBytes)) { "Invalid PNG icon" }
            iconCacheExecutor.execute {
                try {
                    SpaceNotificationIcons.save(context, keys, pngBytes)
                    call.resolve()
                } catch (error: Exception) {
                    call.reject(error.message ?: "Could not cache space icon")
                }
            }
        } catch (error: Exception) {
            call.reject(error.message ?: "Invalid space icon")
        }
    }

    @PluginMethod
    fun clearSpaceIcon(call: PluginCall) {
        try {
            val keys = iconCacheKeys(call)
            iconCacheExecutor.execute {
                try {
                    SpaceNotificationIcons.delete(context, keys)
                    call.resolve()
                } catch (error: Exception) {
                    call.reject(error.message ?: "Could not clear space icon")
                }
            }
        } catch (error: Exception) {
            call.reject(error.message ?: "Invalid space icon keys")
        }
    }

    private val client = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private val requests = ConcurrentHashMap<String, HttpState>()
    private val sockets = ConcurrentHashMap<String, SocketState>()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val drainScheduled = AtomicBoolean(false)
    private val listenerLock = Any()
    private val secretLock = Any()

    private class HttpState(val task: Call, val stream: Boolean) {
        val ended = AtomicBoolean(false)
    }

    private class SocketState(val id: String) {
        val ended = AtomicBoolean(false)
        var socket: WebSocket? = null
        var opened = false
        var closing = false
        var lastBuffered = -1L
    }

    // Capacitor's Plugin.eventListeners is an unsynchronized ArrayList mutated on the plugin thread
    // while OkHttp and scheduler threads emit events. Synchronize every access with a leaf lock.
    @PluginMethod(returnType = PluginMethod.RETURN_NONE)
    override fun addListener(call: PluginCall) = synchronized(listenerLock) { super.addListener(call) }

    @PluginMethod(returnType = PluginMethod.RETURN_NONE)
    override fun removeListener(call: PluginCall) = synchronized(listenerLock) { super.removeListener(call) }

    @PluginMethod(returnType = PluginMethod.RETURN_PROMISE)
    override fun removeAllListeners(call: PluginCall) = synchronized(listenerLock) { super.removeAllListeners(call) }

    override fun removeAllListeners() = synchronized(listenerLock) { super.removeAllListeners() }

    override fun notifyListeners(eventName: String, data: JSObject, retainUntilConsumed: Boolean) {
        synchronized(listenerLock) { super.notifyListeners(eventName, data, retainUntilConsumed) }
    }

    private fun scheduleDrain() {
        if (!drainScheduled.compareAndSet(false, true)) return
        try {
            scheduler.schedule({
                drainScheduled.set(false)
                var more = false
                sockets.values.forEach { state ->
                    runCatching {
                        synchronized(state) {
                            if (!state.ended.get() && state.lastBuffered > 0L && reportBuffered(state) > 0L) {
                                more = true
                            }
                        }
                    }
                }
                if (more) scheduleDrain()
            }, 50, TimeUnit.MILLISECONDS)
        } catch (_: RejectedExecutionException) {
            drainScheduled.set(false)
        }
    }

    private fun required(call: PluginCall, key: String): String =
        call.getString(key) ?: throw IllegalArgumentException("Missing $key")

    private fun payload(vararg pairs: Pair<String, Any?>): JSObject = JSObject().apply {
        pairs.forEach { (key, value) -> put(key, value ?: JSONObject.NULL) }
    }

    private fun bytes(value: String): ByteArray = Base64.decode(value, Base64.DEFAULT)
    private fun base64(value: ByteArray): String = Base64.encodeToString(value, Base64.NO_WRAP)

    private fun request(call: PluginCall): Request {
        val url = required(call, "url")
        require(url.startsWith("https://") || url.startsWith("http://")) { "Expected an HTTP URL" }
        val method = (call.getString("method") ?: "GET").uppercase(Locale.ROOT)
        val encoded = call.getString("bodyBase64")
        val body = when {
            encoded != null -> bytes(encoded).toRequestBody(null)
            method in setOf("POST", "PUT", "PATCH", "PROPPATCH", "REPORT") -> ByteArray(0).toRequestBody(null)
            else -> null
        }
        return Request.Builder().url(url).apply {
            val headers = call.getObject("headers")
            headers?.let { values ->
                values.keys().forEach { name ->
                    if (!name.equals("Origin", ignoreCase = true)) {
                        header(name, requireNotNull(values.getString(name)) { "Invalid header value" })
                    }
                }
            }
        }.method(method, body).build()
    }

    private fun responseInfo(response: Response): JSObject = payload(
        "status" to response.code,
        "statusText" to response.message,
        "redirected" to (response.code in 300..399 && response.header("Location") != null),
        "headers" to JSObject().apply {
            response.headers.names().forEach { name -> put(name, response.headers.values(name).joinToString(", ")) }
        }
    )

    private fun finishStream(id: String, state: HttpState, error: String? = null) {
        if (!state.ended.compareAndSet(false, true)) return
        requests.remove(id, state)
        if (state.stream) {
            val event = payload("requestId" to id)
            if (error != null) event.put("error", error)
            notifyListeners("httpStreamEnd", event)
        }
    }

    private fun startHttp(call: PluginCall, streaming: Boolean) {
        try {
            val id = required(call, "requestId")
            val task = client.newCall(request(call))
            val timeout = call.getInt("timeoutMs") ?: if (streaming) 0 else 60_000
            require(timeout >= 0) { "Invalid timeout" }
            task.timeout().timeout(timeout.toLong(), TimeUnit.MILLISECONDS)
            val state = HttpState(task, streaming)
            require(requests.putIfAbsent(id, state) == null) { "Request ID is already active" }
            task.enqueue(object : Callback {
                override fun onFailure(task: Call, error: IOException) {
                    call.reject(if (task.isCanceled()) "Request cancelled" else error.message ?: "Request failed")
                    finishStream(id, state, if (task.isCanceled()) null else error.message ?: "Request failed")
                }

                override fun onResponse(task: Call, response: Response) {
                    var resolved = false
                    try {
                        response.use {
                            if (task.isCanceled()) throw IOException("Request cancelled")
                            val info = responseInfo(response)
                            if (!streaming) {
                                info.put("bodyBase64", base64(response.body?.bytes() ?: ByteArray(0)))
                                call.resolve(info)
                                resolved = true
                            } else {
                                // Resolve headers first. Reading happens on OkHttp's background callback thread.
                                call.resolve(info)
                                resolved = true
                                response.body?.byteStream()?.use { input ->
                                    val buffer = ByteArray(16 * 1024)
                                    while (true) {
                                        val count = input.read(buffer)
                                        if (count < 0) break
                                        if (task.isCanceled()) throw IOException("Request cancelled")
                                        if (count > 0) notifyListeners("httpStreamChunk", payload(
                                            "requestId" to id,
                                            "chunkBase64" to base64(buffer.copyOf(count))
                                        ))
                                    }
                                }
                            }
                        }
                        finishStream(id, state)
                    } catch (error: Exception) {
                        if (!resolved) call.reject(error.message ?: "Request failed")
                        finishStream(id, state, if (task.isCanceled()) null else error.message ?: "Request failed")
                    }
                }
            })
        } catch (error: Exception) {
            call.reject(error.message ?: "Invalid request")
        }
    }

    @PluginMethod
    fun httpRequest(call: PluginCall) = startHttp(call, false)

    @PluginMethod
    fun httpStreamStart(call: PluginCall) = startHttp(call, true)

    private fun cancelHttp(call: PluginCall) {
        try {
            requests[required(call, "requestId")]?.task?.cancel()
            call.resolve()
        } catch (error: Exception) {
            call.reject(error.message ?: "Invalid request ID")
        }
    }

    @PluginMethod
    fun httpCancel(call: PluginCall) = cancelHttp(call)

    @PluginMethod
    fun httpStreamCancel(call: PluginCall) = cancelHttp(call)

    private fun reportBuffered(state: SocketState): Long {
        val amount = state.socket?.queueSize() ?: 0L
        if (state.lastBuffered != amount) {
            state.lastBuffered = amount
            notifyListeners("wsBuffered", payload("socketId" to state.id, "bufferedAmount" to amount))
        }
        if (amount > 0L) scheduleDrain()
        return amount
    }

    // All socket events use the same per-socket lock, including scheduled drain notifications.
    private fun finishSocket(state: SocketState, code: Int, reason: String, clean: Boolean, error: String? = null) {
        synchronized(state) {
            if (!state.ended.compareAndSet(false, true)) return
            sockets.remove(state.id, state)
            if (error != null) runCatching { notifyListeners("wsError", payload("socketId" to state.id, "message" to error)) }
            runCatching { notifyListeners("wsBuffered", payload("socketId" to state.id, "bufferedAmount" to 0)) }
            runCatching {
                notifyListeners("wsClose", payload(
                    "socketId" to state.id, "code" to code, "reason" to reason, "wasClean" to clean
                ))
            }
        }
    }

    @PluginMethod
    fun wsConnect(call: PluginCall) {
        var active: SocketState? = null
        try {
            val id = required(call, "socketId")
            val url = required(call, "url")
            require(url.startsWith("wss://") || url.startsWith("ws://")) { "Expected a WebSocket URL" }
            val builder = Request.Builder().url(url)
            val headers = call.getObject("headers")
            headers?.let { values ->
                values.keys().forEach { name ->
                    if (!name.equals("Origin", true) && !name.equals("Sec-WebSocket-Protocol", true)) {
                        builder.header(name, requireNotNull(values.getString(name)) { "Invalid header value" })
                    }
                }
            }
            val protocols = call.getArray("protocols")
            val offered = (0 until (protocols?.length() ?: 0)).map { protocols!!.getString(it) }
            if (offered.isNotEmpty()) builder.header("Sec-WebSocket-Protocol", offered.joinToString(", "))
            val request = builder.build()
            val state = SocketState(id)
            require(sockets.putIfAbsent(id, state) == null) { "Socket ID is already active" }
            active = state
            synchronized(state) {
                state.socket = client.newWebSocket(request, object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        synchronized(state) {
                            if (state.ended.get()) { webSocket.cancel(); return }
                            val protocol = response.header("Sec-WebSocket-Protocol") ?: ""
                            if ((protocol.isNotEmpty() && protocol !in offered) || (protocol.isEmpty() && offered.isNotEmpty())) {
                                webSocket.cancel()
                                finishSocket(state, 1006, "", false, "Invalid negotiated WebSocket protocol")
                                return
                            }
                            state.opened = true
                            notifyListeners("wsOpen", payload("socketId" to id, "protocol" to protocol))
                        }
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        synchronized(state) {
                            if (!state.ended.get() && !state.closing) notifyListeners("wsMessage", payload(
                                "socketId" to id, "data" to text, "isBinary" to false
                            ))
                        }
                    }

                    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                        synchronized(state) {
                            if (!state.ended.get() && !state.closing) notifyListeners("wsMessage", payload(
                                "socketId" to id, "data" to bytes.base64(), "isBinary" to true
                            ))
                        }
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        synchronized(state) {
                            state.closing = true
                            // Empty peer close frames use 1005, which cannot be sent on the wire.
                            val safeCode = if (code == 1000 || code in 3000..4999) code else 1000
                            webSocket.close(safeCode, reason)
                        }
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                        finishSocket(state, code, reason, true)
                    }

                    override fun onFailure(webSocket: WebSocket, error: Throwable, response: Response?) {
                        response?.close()
                        finishSocket(state, 1006, "", false, error.message ?: "WebSocket failed")
                    }
                })
            }
            call.resolve()
        } catch (error: Exception) {
            active?.let { finishSocket(it, 1006, "", false, error.message ?: "WebSocket failed") }
            call.reject(error.message ?: "Invalid WebSocket request")
        }
    }

    @PluginMethod
    fun wsSend(call: PluginCall) {
        try {
            val state = sockets[required(call, "socketId")] ?: throw IllegalStateException("Socket is closed")
            synchronized(state) {
                check(state.opened && !state.closing && !state.ended.get()) { "Socket is not open" }
                val socket = state.socket ?: throw IllegalStateException("Socket is closed")
                val data = required(call, "data")
                val sent = if (call.getBoolean("isBinary") == true) socket.send(bytes(data).toByteString()) else socket.send(data)
                check(sent) { "WebSocket send failed" }
                call.resolve(payload("bufferedAmount" to reportBuffered(state)))
            }
        } catch (error: Exception) {
            call.reject(error.message ?: "WebSocket send failed")
        }
    }

    private fun closeSocket(state: SocketState, code: Int, reason: String) {
        synchronized(state) {
            if (state.ended.get() || state.closing) return
            state.closing = true
            if (!state.opened) {
                state.socket?.cancel()
                finishSocket(state, 1006, "", false)
            } else {
                val accepted = state.socket?.close(code, reason) == true
                if (!accepted) {
                    state.socket?.cancel()
                    finishSocket(state, 1006, "", false)
                } else {
                    try {
                        scheduler.schedule({
                            runCatching {
                                synchronized(state) {
                                    if (!state.ended.get()) {
                                        state.socket?.cancel()
                                        finishSocket(state, 1006, "", false)
                                    }
                                }
                            }
                        }, 5, TimeUnit.SECONDS)
                    } catch (_: RejectedExecutionException) {
                        state.socket?.cancel()
                        finishSocket(state, 1006, "", false)
                    }
                }
            }
        }
    }

    @PluginMethod
    fun wsClose(call: PluginCall) {
        try {
            val id = required(call, "socketId")
            val code = call.getInt("code") ?: 1000
            val reason = call.getString("reason") ?: ""
            require(code == 1000 || code in 3000..4999) { "Invalid WebSocket close code" }
            require(reason.toByteArray(Charsets.UTF_8).size <= 123) { "WebSocket close reason is too long" }
            sockets[id]?.let { closeSocket(it, code, reason) }
            call.resolve()
        } catch (error: Exception) {
            call.reject(error.message ?: "WebSocket close failed")
        }
    }

    @PluginMethod
    fun wsCloseAll(call: PluginCall) {
        sockets.values.toList().forEach { closeSocket(it, 1000, "") }
        call.resolve()
    }

    private fun preferences() = context.getSharedPreferences("clowdy_secure_secrets", Context.MODE_PRIVATE)
    private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun secretKey(create: Boolean): SecretKey? {
        val store = keyStore()
        val existing = store.getKey(KEY_ALIAS, null)
        if (existing is SecretKey) return existing
        if (!create) return null
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
        }.generateKey()
    }

    private fun invalidKey(error: Throwable): Boolean =
        error is KeyPermanentlyInvalidatedException || error is UnrecoverableKeyException ||
            (error.cause?.let { it !== error && invalidKey(it) } == true)

    private fun resetSecrets() {
        preferences().edit().clear().commit()
        keyStore().deleteEntry(KEY_ALIAS)
    }

    @PluginMethod
    fun secretGet(call: PluginCall) {
        synchronized(secretLock) {
            try {
                val name = required(call, "key")
                val encoded = preferences().getString(name, null)
                if (encoded == null) { call.resolve(payload("value" to null)); return }
                val value = try {
                    val key = secretKey(false)
                    if (key == null) {
                        resetSecrets()
                        null
                    } else {
                        val data = bytes(encoded)
                        require(data.size >= 28) { "Invalid encrypted secret" }
                        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, data.copyOfRange(0, 12)))
                        cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
                        String(cipher.doFinal(data.copyOfRange(12, data.size)), Charsets.UTF_8)
                    }
                } catch (error: Exception) {
                    if (invalidKey(error)) resetSecrets() else preferences().edit().remove(name).commit()
                    null
                }
                call.resolve(payload("value" to value))
            } catch (error: Exception) {
                call.reject(error.message ?: "Could not read secret")
            }
        }
    }

    @PluginMethod
    fun secretSet(call: PluginCall) {
        synchronized(secretLock) {
            try {
                val name = required(call, "key")
                val value = required(call, "value")
                fun encrypt(): String {
                    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.ENCRYPT_MODE, secretKey(true))
                    cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
                    return base64(cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8)))
                }
                val encoded = try { encrypt() } catch (error: Exception) {
                    if (!invalidKey(error)) throw error
                    resetSecrets()
                    encrypt()
                }
                check(preferences().edit().putString(name, encoded).commit()) { "Could not save secret" }
                call.resolve()
            } catch (error: Exception) {
                call.reject(error.message ?: "Could not save secret")
            }
        }
    }

    @PluginMethod
    fun secretDelete(call: PluginCall) {
        synchronized(secretLock) {
            try {
                check(preferences().edit().remove(required(call, "key")).commit()) { "Could not delete secret" }
                call.resolve()
            } catch (error: Exception) {
                call.reject(error.message ?: "Could not delete secret")
            }
        }
    }

    @PluginMethod
    fun isPushConfigured(call: PluginCall) {
        val configured = try {
            val resId = context.resources.getIdentifier("google_app_id", "string", context.packageName)
            if (resId == 0 || context.getString(resId).isBlank()) {
                false
            } else {
                val firebaseAppClass = Class.forName("com.google.firebase.FirebaseApp")
                val apps = firebaseAppClass.getMethod("getApps", Context::class.java).invoke(null, context) as? List<*>
                apps?.isNotEmpty() == true
            }
        } catch (_: Throwable) {
            false
        }
        call.resolve(payload("configured" to configured))
    }

    // Key generation and signing can take seconds in a secure element, so they stay off the shared plugin thread.
    private val sshKeyExecutor = Executors.newSingleThreadExecutor()
    private val sshSignCall = AtomicReference<PluginCall?>()

    private fun sshKeyPreferences() = context.getSharedPreferences("clowdy_ssh_keys", Context.MODE_PRIVATE)

    private fun sshKeyTask(call: PluginCall, failure: String, task: () -> Unit) {
        try {
            sshKeyExecutor.execute {
                try {
                    task()
                } catch (error: Exception) {
                    call.reject(error.message ?: failure)
                }
            }
        } catch (_: RejectedExecutionException) {
            call.reject(failure)
        }
    }

    private fun sshKeyId(call: PluginCall): String =
        required(call, "id").also { require(SSH_KEY_ID.matches(it)) { "Invalid SSH key ID" } }

    /** Before Android 11 a key that asks on every use accepts only biometrics, without the screen lock. */
    private fun sshKeyAuthenticators(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) BIOMETRIC_STRONG or DEVICE_CREDENTIAL else BIOMETRIC_STRONG

    private fun canAuthenticate(authenticators: Int): Boolean =
        BiometricManager.from(context).canAuthenticate(authenticators) == BiometricManager.BIOMETRIC_SUCCESS

    private fun sshKeyInfo(key: PrivateKey): KeyInfo =
        KeyFactory.getInstance(key.algorithm, "AndroidKeyStore").getKeySpec(key, KeyInfo::class.java)

    private fun isHardwareKey(info: KeyInfo): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            info.securityLevel in setOf(
                KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT,
                KeyProperties.SECURITY_LEVEL_STRONGBOX,
                KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE
            )
        } else {
            @Suppress("DEPRECATION")
            info.isInsideSecureHardware
        }

    /** Android reports where a key lives only for an existing key, so a throwaway one answers for the device. */
    private val hasSshKeyHardware: Boolean by lazy {
        try {
            val spec = KeyGenParameterSpec.Builder(SSH_PROBE_ALIAS, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build()
            isHardwareKey(sshKeyInfo(generateSshKeyPair(spec).private))
        } finally {
            keyStore().deleteEntry(SSH_PROBE_ALIAS)
        }
    }

    private fun generateSshKeyPair(spec: KeyGenParameterSpec): KeyPair =
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
            .apply { initialize(spec) }
            .generateKeyPair()

    private fun sshKeySpec(alias: String): KeyGenParameterSpec.Builder =
        KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(true)
            .apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    setUserAuthenticationParameters(
                        0, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL
                    )
                } else {
                    @Suppress("DEPRECATION")
                    setUserAuthenticationValidityDurationSeconds(-1)
                }
            }

    /** Returns the new pair and where it lives. */
    private fun createSshKeyPair(alias: String): Pair<KeyPair, String> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)) {
            try {
                return generateSshKeyPair(sshKeySpec(alias).setIsStrongBoxBacked(true).build()) to "strongbox"
            } catch (_: ProviderException) {
                // StrongBoxUnavailableException is one of these: no free slot, or no support for these parameters.
            }
        }
        return generateSshKeyPair(sshKeySpec(alias).build()) to "keystore"
    }

    @PluginMethod
    fun sshKeyCapabilities(call: PluginCall) = sshKeyTask(call, "Couldn't check SSH key support") {
        val hardware = hasSshKeyHardware
        call.resolve(payload(
            "supported" to (hardware && canAuthenticate(sshKeyAuthenticators())),
            "biometric" to if (canAuthenticate(BIOMETRIC_STRONG)) "biometrics" else "none",
            "hardwareBacked" to hardware
        ))
    }

    @PluginMethod
    fun sshKeyList(call: PluginCall) = sshKeyTask(call, "Couldn't read SSH keys") {
        val store = keyStore()
        val keys = sshKeyPreferences().all
            .filterKeys { store.containsAlias(SSH_KEY_ALIAS_PREFIX + it) }
            .values.filterIsInstance<String>()
            .map { JSObject(it) }
            .sortedBy { it.getLong("createdAt") }
        call.resolve(payload("keys" to JSArray(keys)))
    }

    @PluginMethod
    fun sshKeyCreate(call: PluginCall) = sshKeyTask(call, "Couldn't create the SSH key") {
        val name = required(call, "name").trim()
        require(name.length in 1..100 && name.none { it.isISOControl() }) { "Invalid SSH key name" }
        check(canAuthenticate(sshKeyAuthenticators())) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) "Set up a screen lock to create an SSH key"
            else "Set up a fingerprint or face unlock to create an SSH key"
        }
        val id = UUID.randomUUID().toString()
        val alias = SSH_KEY_ALIAS_PREFIX + id
        try {
            val (pair, backing) = createSshKeyPair(alias)
            val info = sshKeyInfo(pair.private)
            check(isHardwareKey(info) && info.isUserAuthenticationRequirementEnforcedBySecureHardware) {
                "This device can't keep SSH keys in secure hardware"
            }
            val key = payload(
                "id" to id,
                "name" to name,
                "publicKeyPointBase64" to base64(publicKeyPoint(pair.public as ECPublicKey)),
                "backing" to backing,
                "createdAt" to System.currentTimeMillis()
            )
            check(sshKeyPreferences().edit().putString(id, key.toString()).commit()) { "Couldn't save the SSH key" }
            call.resolve(payload("key" to key))
        } catch (error: Exception) {
            runCatching { keyStore().deleteEntry(alias) }
            throw error
        }
    }

    @PluginMethod
    fun sshKeyDelete(call: PluginCall) = sshKeyTask(call, "Couldn't delete the SSH key") {
        val id = sshKeyId(call)
        keyStore().deleteEntry(SSH_KEY_ALIAS_PREFIX + id)
        check(sshKeyPreferences().edit().remove(id).commit()) { "Couldn't delete the SSH key" }
        call.resolve()
    }

    @PluginMethod
    fun sshKeySign(call: PluginCall) {
        if (!sshSignCall.compareAndSet(null, call)) {
            call.reject("Another SSH request is waiting for confirmation")
            return
        }
        sshSignTask(call) {
            val id = sshKeyId(call)
            val data = bytes(required(call, "dataBase64"))
            require(data.isNotEmpty() && data.size <= MAX_SSH_SIGN_BYTES) { "Invalid data to sign" }
            val prompt = call.getString("prompt")?.trim().orEmpty().ifEmpty { "Sign SSH request" }
            val key = keyStore().getKey(SSH_KEY_ALIAS_PREFIX + id, null) as? PrivateKey
                ?: throw IllegalStateException("This SSH key is no longer on this device")
            val signature = Signature.getInstance("SHA256withECDSA").apply { initSign(key) }
            ContextCompat.getMainExecutor(context).execute { promptSshSign(call, signature, data, prompt) }
        }
    }

    /** Every outcome of a signature goes through here, so the next request is never left waiting for this one. */
    private fun finishSshSign(call: PluginCall, signature: ByteArray?, error: String? = null) {
        if (!sshSignCall.compareAndSet(call, null)) return
        if (signature != null) call.resolve(payload("signatureDerBase64" to base64(signature)))
        else call.reject(error ?: "Couldn't sign the SSH request")
    }

    private fun sshSignTask(call: PluginCall, task: () -> Unit) {
        try {
            sshKeyExecutor.execute {
                try {
                    task()
                } catch (error: Exception) {
                    finishSshSign(call, null,
                        if (invalidKey(error)) "This SSH key stopped working after a change to the screen lock or biometrics"
                        else error.message)
                }
            }
        } catch (_: RejectedExecutionException) {
            finishSshSign(call, null)
        }
    }

    private fun promptSshSign(call: PluginCall, signature: Signature, data: ByteArray, prompt: String) {
        try {
            val host = activity
            // BiometricPrompt silently ignores a request made in the background and never calls back.
            if (host == null || host.isFinishing || host.isDestroyed || host.supportFragmentManager.isStateSaved) {
                finishSshSign(call, null, "Open Clowdy to confirm the SSH request")
                return
            }
            val authenticators = sshKeyAuthenticators()
            val info = BiometricPrompt.PromptInfo.Builder()
                .setTitle(context.getString(R.string.app_name))
                .setDescription(prompt)
                .setAllowedAuthenticators(authenticators)
                .apply {
                    // The screen lock option brings its own way out, and a second button is refused next to it.
                    if (authenticators and DEVICE_CREDENTIAL == 0) {
                        setNegativeButtonText(context.getString(android.R.string.cancel))
                    }
                }
                .build()
            BiometricPrompt(host, ContextCompat.getMainExecutor(context), object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    val approved = result.cryptoObject?.signature
                    if (approved == null) {
                        finishSshSign(call, null)
                        return
                    }
                    sshSignTask(call) {
                        approved.update(data)
                        finishSshSign(call, approved.sign())
                    }
                }

                override fun onAuthenticationError(code: Int, message: CharSequence) {
                    val cancelled = code == BiometricPrompt.ERROR_USER_CANCELED ||
                        code == BiometricPrompt.ERROR_NEGATIVE_BUTTON || code == BiometricPrompt.ERROR_CANCELED
                    finishSshSign(call, null, if (cancelled) "Cancelled" else message.toString())
                }
            }).authenticate(info, BiometricPrompt.CryptoObject(signature))
        } catch (error: Exception) {
            finishSshSign(call, null, error.message)
        }
    }

    override fun handleOnDestroy() {
        // The prompt goes away with the activity and reports nothing.
        sshSignCall.get()?.let { finishSshSign(it, null, "Cancelled") }
        sshKeyExecutor.shutdown()
        iconCacheExecutor.shutdown()
        requests.values.forEach { it.task.cancel() }
        sockets.values.toList().forEach { state ->
            synchronized(state) {
                state.socket?.cancel()
                finishSocket(state, 1006, "", false)
            }
        }
        scheduler.shutdownNow()
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
    }

    companion object {
        private const val KEY_ALIAS = "app.clowdy.mobile.secrets"
        private const val SSH_KEY_ALIAS_PREFIX = "app.clowdy.mobile.ssh."
        private const val SSH_PROBE_ALIAS = "app.clowdy.mobile.ssh-probe"
        private const val MAX_SSH_SIGN_BYTES = 256 * 1024
        private val SSH_KEY_ID = Regex("[A-Za-z0-9_-]{1,64}")

        /** The uncompressed X9.62 point: 0x04, then X and Y as 32 big-endian bytes each. */
        internal fun publicKeyPoint(key: ECPublicKey): ByteArray =
            byteArrayOf(4) + coordinate(key.w.affineX) + coordinate(key.w.affineY)

        /** BigInteger drops leading zeros and may add a sign byte, and the point allows neither. */
        private fun coordinate(value: BigInteger): ByteArray {
            val digits = value.toByteArray().dropWhile { it == 0.toByte() }.toByteArray()
            require(digits.size <= 32) { "Unexpected public key size" }
            return ByteArray(32 - digits.size) + digits
        }
    }
}
