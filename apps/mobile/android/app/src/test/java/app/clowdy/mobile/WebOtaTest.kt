package app.clowdy.mobile

import com.google.crypto.tink.subtle.Ed25519Sign
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest
import java.util.Base64
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class WebOtaTest {
    @get:Rule val temp = TemporaryFolder()
    private fun hash(data: ByteArray) = WebOtaZip.hex(MessageDigest.getInstance("SHA-256").digest(data))
    private fun info(data: ByteArray) = WebOtaFile(data.size.toLong(), hash(data))
    private fun reject(block: () -> Unit) {
        try { block(); fail("Expected rejection") } catch (_: Exception) { }
    }
    private val index = "<html>Clowdy</html>".toByteArray()
    private val prefix = byteArrayOf(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00)
    private fun pem(key: ByteArray) = "-----BEGIN PUBLIC KEY-----\n" +
        Base64.getEncoder().encodeToString(prefix + key) + "\n-----END PUBLIC KEY-----"

    @Test fun verifiesExactBodyWithRawAndEncodedPem() {
        val key = Ed25519Sign.KeyPair.newKeyPair()
        val body = "{\"target\":\"mobile\",\"text\":\"café\"}\n"
        val signature = Base64.getEncoder().encodeToString(Ed25519Sign(key.privateKey).sign(body.toByteArray()))
        val publicKey = pem(key.publicKey)
        WebOtaCrypto.verify(body, signature, publicKey)
        WebOtaCrypto.verify(body, signature, Base64.getEncoder().encodeToString(publicKey.toByteArray()))
        WebOtaCrypto.verify(body, signature, publicKey.replace("\n", "\\n"))
        reject { WebOtaCrypto.verify(body.trim(), signature, publicKey) }
        reject { WebOtaCrypto.verify(body + "!", signature, publicKey) }
        reject { WebOtaCrypto.verify(body, signature, pem(Ed25519Sign.KeyPair.newKeyPair().publicKey)) }
        val wrong = Base64.getDecoder().decode(signature).apply { this[0] = (this[0].toInt() xor 1).toByte() }
        reject { WebOtaCrypto.verify(body, Base64.getEncoder().encodeToString(wrong), publicKey) }
        reject { WebOtaCrypto.verify(body, "%%%", publicKey) }
        reject { WebOtaCrypto.verify(body, "AA==", publicKey) }
    }

    @Test fun rejectsOtherSpkiAlgorithmsAndLengths() {
        val key = Ed25519Sign.KeyPair.newKeyPair().publicKey
        val der = prefix + key
        der[8] = 0x71
        reject { WebOtaCrypto.publicKey("-----BEGIN PUBLIC KEY-----\n" + Base64.getEncoder().encodeToString(der) +
            "\n-----END PUBLIC KEY-----") }
        reject { WebOtaCrypto.publicKey(pem(key + byteArrayOf(0))) }
        reject { WebOtaCrypto.publicKey(pem(key.copyOf(31))) }
    }

    private fun body(): JSONObject = JSONObject().put("format", 1).put("target", "mobile").put("channel", "stable")
        .put("version", 42).put("minShell", "0.2.0")
        .put("archive", JSONObject().put("name", "mobile-bundle-42.zip").put("size", 100).put("sha256", "a".repeat(64)))
        .put("files", JSONObject().put("index.html", JSONObject().put("size", index.size).put("sha256", hash(index))))

    @Test fun rejectsWrongManifestDomain() {
        assertEquals(42L, WebOtaManifest.parse(body().toString(), "stable").version)
        listOf("target" to "desktop", "channel" to "dev", "format" to 2, "format" to "1", "format" to 1.5).forEach { (k, v) ->
            reject { WebOtaManifest.parse(body().put(k, v).toString(), "stable") }
        }
        reject { WebOtaManifest.parse(body().toString(), "dev") }
        reject { WebOtaManifest.parse(body().toString(), "nightly") }
    }

    @Test fun rejectsInvalidManifestMetadata() {
        listOf("version" to 0, "version" to 1.5, "version" to -1, "minShell" to "0.2", "minShell" to "0.2.0-dev").forEach { (k,v) ->
            reject { WebOtaManifest.parse(body().put(k, v).toString(), "stable") }
        }
        reject { WebOtaManifest.parse(body().put("files", JSONObject()).toString(), "stable") }
        reject { WebOtaManifest.parse(body().apply { getJSONObject("archive").put("name", "../bundle.zip") }.toString(), "stable") }
        reject { WebOtaManifest.parse(body().apply { getJSONObject("files").getJSONObject("index.html").put("sha256", "no") }
            .toString(), "stable") }
    }

    @Test fun comparesShellSemverNumerically() {
        assertTrue(WebOtaManifest.compareShell("0.10.0", "0.2.9") > 0)
        assertTrue(WebOtaManifest.compareShell("1.0.0", "0.999.999") > 0)
        assertTrue(WebOtaManifest.compareShell("0.2.0", "0.2.1") < 0)
        assertEquals(0, WebOtaManifest.compareShell("0.2.0", "0.2.0"))
        assertTrue(WebOtaManifest.compareShell("999999999999999999999.0.0", "2.0.0") > 0)
        reject { WebOtaManifest.compareShell("0.2", "0.2.0") }
    }

    @Test fun crossChannelDowngradesPreserveBlockedVersions() {
        assertTrue(WebOtaManifest.shouldInstall(4, "stable", 9, "dev", false, emptySet()))
        assertTrue(WebOtaManifest.shouldInstall(4, "dev", 9, "stable", false, emptySet()))
        assertFalse(WebOtaManifest.shouldInstall(4, "stable", 9, "stable", false, emptySet()))
        assertTrue(WebOtaManifest.shouldInstall(4, "stable", 9, "stable", true, emptySet()))
        assertFalse(WebOtaManifest.shouldInstall(4, "stable", 4, "stable", true, emptySet()))
        assertFalse(WebOtaManifest.shouldInstall(4, "stable", 9, "dev", true, setOf("stable:4")))
        assertTrue(WebOtaManifest.shouldInstall(4, "dev", null, null, false, setOf("stable:4")))
    }

    private fun archive(entries: Map<String, ByteArray>): File {
        val zip = temp.newFile()
        ZipOutputStream(zip.outputStream()).use { output ->
            entries.forEach { (name, bytes) ->
                output.putNextEntry(ZipEntry(name)); output.write(bytes); output.closeEntry()
            }
        }
        return zip
    }
    private fun manifest(zip: File, files: Map<String, ByteArray> = mapOf("index.html" to index)) =
        WebOtaManifest(42, "stable", "0.2.0", "mobile-bundle-42.zip", info(zip.readBytes()), files.mapValues { info(it.value) })
    private fun destination() = File(temp.newFolder(), "staging")

    @Test fun extractsExactlyListedFiles() {
        val files = mapOf("index.html" to index, "assets/app.js" to "javascript".toByteArray(), "empty" to byteArrayOf())
        val zip = archive(files)
        val out = destination()
        WebOtaZip.extract(zip, out, manifest(zip, files))
        files.forEach { (path, data) -> assertArrayEquals(data, File(out, path).readBytes()) }
    }

    @Test fun rejectsTraversalAndAmbiguousPaths() {
        listOf("../outside", "/absolute", "a/../index.html", "a\\index.html", "C:/index.html", "./index.html",
            "a//index.html", "bad\nname").forEach { name ->
            val zip = archive(mapOf(name to index))
            reject { WebOtaZip.extract(zip, destination(), manifest(zip, mapOf(name to index))) }
        }
    }

    @Test fun rejectsUnlistedMissingAndDirectoryEntries() {
        val zip = archive(mapOf("index.html" to index, "extra" to index))
        val out = destination()
        reject { WebOtaZip.extract(zip, out, manifest(zip)) }
        assertFalse(out.exists())
        val missing = archive(mapOf("extra" to index))
        reject { WebOtaZip.extract(missing, destination(), manifest(missing, mapOf("index.html" to index, "extra" to index))) }
        val directory = archive(mapOf("assets/" to byteArrayOf(), "index.html" to index))
        reject { WebOtaZip.extract(directory, destination(), manifest(directory)) }
    }

    @Test fun rejectsArchiveAndFileSizeOrHashMismatch() {
        val zip = archive(mapOf("index.html" to index))
        val valid = manifest(zip)
        reject { WebOtaZip.extract(zip, destination(), valid.copy(archive = valid.archive.copy(size = zip.length() + 1))) }
        reject { WebOtaZip.extract(zip, destination(), valid.copy(archive = valid.archive.copy(sha256 = "0".repeat(64)))) }
        reject { WebOtaZip.extract(zip, destination(), valid.copy(files = mapOf("index.html" to info(index).copy(size = 1)))) }
        reject { WebOtaZip.extract(zip, destination(), valid.copy(files = mapOf("index.html" to info(index).copy(sha256 = "0".repeat(64))))) }
        reject { WebOtaZip.extract(zip, destination(), valid.copy(files = mapOf("index.html" to info(index).copy(size = index.size + 1L)))) }
    }

    @Test fun rejectsSymlinkCentralMetadata() {
        val zip = archive(mapOf("index.html" to index))
        val bytes = zip.readBytes()
        val central = bytes.indices.first { it + 3 < bytes.size && bytes[it] == 0x50.toByte() && bytes[it+1] == 0x4b.toByte() &&
            bytes[it+2] == 0x01.toByte() && bytes[it+3] == 0x02.toByte() }
        bytes[central + 41] = 0xa0.toByte() // S_IFLNK in upper Unix mode bits
        zip.writeBytes(bytes)
        reject { WebOtaZip.extract(zip, destination(), manifest(zip)) }
    }

    @Test fun rejectsEntryCountAndDeclaredFileSizeLimits() {
        val zip = archive((0..WebOtaZip.MAX_ENTRIES).associate { "file$it" to byteArrayOf() })
        reject { WebOtaZip.extract(zip, destination(), manifest(zip)) }
        val body = body().apply { getJSONObject("files").getJSONObject("index.html").put("size", WebOtaZip.MAX_FILE_SIZE + 1) }
        reject { WebOtaManifest.parse(body.toString(), "stable") }
        val huge = body().apply { getJSONObject("archive").put("size", WebOtaZip.MAX_TOTAL_SIZE + 1) }
        reject { WebOtaManifest.parse(huge.toString(), "stable") }
    }

    @Test fun rejectsTotalUncompressedLimitAndDuplicatePaths() {
        val files = JSONObject()
        repeat(5) { i -> files.put(if (i == 0) "index.html" else "file$i",
            JSONObject().put("size", WebOtaZip.MAX_FILE_SIZE).put("sha256", "a".repeat(64))) }
        reject { WebOtaManifest.parse(body().put("files", files).toString(), "stable") }
        val zip = archive(mapOf("index.html" to index, "other.html" to index))
        // Both names have equal byte length, preserving local and central structure.
        val duplicated = String(zip.readBytes(), Charsets.ISO_8859_1).replace("other.html", "index.html")
        zip.writeBytes(duplicated.toByteArray(Charsets.ISO_8859_1))
        reject { WebOtaZip.extract(zip, destination(), manifest(zip)) }
    }

    @Test fun downloadVerificationBoundsUnknownLengthStreams() {
        val target = temp.newFile()
        WebOtaZip.saveVerified(index.inputStream(), target, info(index))
        assertArrayEquals(index, target.readBytes())
        reject { WebOtaZip.saveVerified((index + index).inputStream(), target, info(index)) }
        reject { WebOtaZip.saveVerified(index.inputStream(), target, info(index).copy(size = index.size + 1L)) }
        reject { WebOtaZip.saveVerified(index.inputStream(), target, info(index).copy(sha256 = "0".repeat(64))) }
    }

    private class Store(var state: WebOtaState = WebOtaState()) : WebOtaStore {
        override fun read() = state
        override fun write(state: WebOtaState) { this.state = state }
    }
    private fun bundle(root: File, name: String): String = File(root, "bundles/$name").apply {
        mkdirs(); File(this, "index.html").writeText("OK")
    }.absolutePath
    private fun initial() = WebOtaState(lastShellVersion = "0.2.0", lastVersionCode = 1)

    @Test fun secondUnconfirmedBootRollsBackAndBlocksOnlyFailedChannelVersion() {
        val root = temp.newFolder()
        val old = bundle(root, "stable-10")
        val failed = bundle(root, "dev-42")
        val store = Store(initial().copy(channel = "dev", activePath = failed, activeVersion = 42, activeChannel = "dev",
            previousPath = old, previousVersion = 10, previousChannel = "stable", pendingVersion = 42, pendingChannel = "dev"))
        var loaded: String? = null
        val manager = WebOtaManager(root, store) { loaded = it }
        manager.prepare("0.2.0", 1)
        assertEquals(1, store.state.pendingAttempts)
        assertEquals(failed, loaded)
        manager.prepare("0.2.0", 1)
        assertEquals(old, loaded)
        assertEquals(10L, store.state.activeVersion)
        assertEquals("stable", store.state.activeChannel)
        assertEquals("dev", store.state.channel)
        assertEquals(setOf("dev:42"), store.state.blocked)
        assertNull(store.state.pendingVersion)
        assertFalse(File(failed).exists())
        assertTrue(File(old).exists())
    }

    @Test fun rollbackFallsBackToBundledAssetsWhenPreviousIsMissing() {
        val root = temp.newFolder()
        val failed = bundle(root, "stable-42")
        val store = Store(initial().copy(activePath = failed, activeVersion = 42, activeChannel = "stable",
            previousPath = File(root, "missing").absolutePath, pendingVersion = 42, pendingChannel = "stable", pendingAttempts = 1))
        var loaded: String? = "untouched"
        WebOtaManager(root, store) { loaded = it }.prepare("0.2.0", 1)
        assertNull(loaded)
        assertNull(store.state.activeVersion)
        assertEquals(setOf("stable:42"), store.state.blocked)
    }

    @Test fun shellChangeClearsOtaButKeepsPreferredChannel() {
        listOf("0.3.0" to 1L, "0.2.0" to 2L).forEach { (shell, code) ->
            val root = temp.newFolder()
            val active = bundle(root, "dev-42")
            val store = Store(initial().copy(channel = "dev", activePath = active, activeVersion = 42, activeChannel = "dev",
                pendingVersion = 42, pendingChannel = "dev", blocked = setOf("dev:41")))
            var loaded: String? = active
            WebOtaManager(root, store) { loaded = it }.prepare(shell, code)
            assertNull(loaded)
            assertEquals("dev", store.state.channel)
            assertNull(store.state.activeVersion)
            assertNull(store.state.pendingVersion)
            assertTrue(store.state.blocked.isEmpty())
            assertFalse(File(active).exists())
        }
    }

    @Test fun activationIsAtomicAndOldPageCannotConfirmNewBundle() {
        val root = temp.newFolder()
        val old = bundle(root, "dev-90")
        val stale = bundle(root, "dev-89")
        val store = Store(initial().copy(activePath = old, activeVersion = 90, activeChannel = "dev"))
        val manager = WebOtaManager(root, store)
        val zip = archive(mapOf("index.html" to index))
        val staging = File(root, "staging")
        WebOtaZip.extract(zip, staging, manifest(zip))
        manager.activate(staging, manifest(zip))
        assertFalse(staging.exists())
        assertFalse(File(stale).exists())
        assertTrue(File(old).exists())
        assertEquals(42L, store.state.readyVersion)
        assertEquals(old, store.state.previousPath)
        manager.confirmBoot(old)
        assertEquals(42L, store.state.pendingVersion)
        val path = manager.applied()
        assertEquals(1, store.state.pendingAttempts)
        assertNull(store.state.readyVersion)
        manager.confirmBoot(path)
        assertNull(store.state.pendingVersion)
        manager.prepare("0.2.0", 1)
        assertEquals(42L, store.state.activeVersion)
        assertTrue(store.state.blocked.isEmpty())
    }

    @Test fun switchingBackToRetainedPreviousBundleWorks() {
        val root = temp.newFolder()
        val oldStable = bundle(root, "stable-42")
        val activeDev = bundle(root, "dev-90")
        val store = Store(initial().copy(activePath = activeDev, activeVersion = 90, activeChannel = "dev",
            previousPath = oldStable, previousVersion = 42, previousChannel = "stable"))
        val manager = WebOtaManager(root, store)
        val zip = archive(mapOf("index.html" to index))
        val staging = File(root, "staging")
        WebOtaZip.extract(zip, staging, manifest(zip))
        manager.activate(staging, manifest(zip))
        assertEquals(oldStable, store.state.activePath)
        assertEquals(activeDev, store.state.previousPath)
        assertArrayEquals(index, File(oldStable, "index.html").readBytes())
    }

    @Test fun nightlyStableNightlyCycleReplacesRetainedBundleSafely() {
        val root = temp.newFolder()
        val nightly = bundle(root, "dev-90")
        val store = Store(initial().copy(activePath = nightly, activeVersion = 90, activeChannel = "dev"))
        val manager = WebOtaManager(root, store)
        val zip = archive(mapOf("index.html" to index))
        listOf("stable" to 42L, "dev" to 90L).forEach { (channel, version) ->
            val staging = File(root, "staging")
            val manifest = manifest(zip).copy(channel = channel, version = version)
            WebOtaZip.extract(zip, staging, manifest)
            manager.activate(staging, manifest)
            val loaded = manager.applied()
            manager.confirmBoot(loaded)
            assertEquals(version, manager.runningState().activeVersion)
            assertEquals(channel, manager.runningState().activeChannel)
            assertNull(store.state.pendingVersion)
        }
        assertEquals(nightly, store.state.activePath)
        assertArrayEquals(index, File(nightly, "index.html").readBytes())
        assertTrue(File(root, "bundles/stable-42/index.html").isFile)
    }

    @Test fun stagedUpdatesCanBeReplacedWithoutLosingRunningFallback() {
        val root = temp.newFolder()
        val runningPath = bundle(root, "stable-10")
        val store = Store(initial().copy(activePath = runningPath, activeVersion = 10, activeChannel = "stable"))
        val manager = WebOtaManager(root, store)
        val zip = archive(mapOf("index.html" to index))
        fun stage(channel: String, version: Long) {
            val staging = File(root, "staging")
            val manifest = manifest(zip).copy(channel = channel, version = version)
            WebOtaZip.extract(zip, staging, manifest)
            manager.activate(staging, manifest)
        }
        stage("dev", 90)
        stage("stable", 42)
        assertEquals(42L, store.state.readyVersion)
        assertEquals("stable", store.state.readyChannel)
        assertEquals(runningPath, store.state.previousPath)
        assertFalse(File(root, "bundles/dev-90").exists())
        manager.applied()
        reject { stage("dev", 91) }
        assertTrue(manager.rollbackIfPending(store.state.activePath))
        assertEquals(runningPath, store.state.activePath)
    }

    @Test fun stateReportsRunningBundleUntilReloadOrRestart() {
        val root = temp.newFolder()
        val store = Store(initial())
        val manager = WebOtaManager(root, store)
        val zip = archive(mapOf("index.html" to index))
        val staging = File(root, "staging")
        WebOtaZip.extract(zip, staging, manifest(zip))
        manager.activate(staging, manifest(zip))
        assertNull(manager.runningState().activeVersion)
        assertNull(manager.runningState().activeChannel)
        assertNull(manager.runningState().activePath)
        assertEquals(42L, manager.runningState().readyVersion)
        manager.prepare("0.2.0", 1)
        assertEquals(42L, manager.runningState().activeVersion)
        assertEquals("stable", manager.runningState().activeChannel)
        assertNull(manager.runningState().readyVersion)
    }

    @Test fun channelSwitchToRunningBundleCancelsWaitingUpdate() {
        val root = temp.newFolder()
        val runningPath = bundle(root, "dev-90")
        val store = Store(initial().copy(activePath = runningPath, activeVersion = 90, activeChannel = "dev"))
        val manager = WebOtaManager(root, store)
        val zip = archive(mapOf("index.html" to index))
        val staging = File(root, "staging")
        WebOtaZip.extract(zip, staging, manifest(zip))
        manager.activate(staging, manifest(zip))
        assertEquals(90L, manager.runningState().activeVersion)
        assertEquals("dev", manager.runningState().activeChannel)
        assertEquals(42L, manager.runningState().readyVersion)
        assertTrue(manager.cancelReadyIfRunning("dev", 90))
        assertNull(store.state.readyVersion)
        assertNull(store.state.pendingVersion)
        assertEquals(runningPath, store.state.activePath)
        assertFalse(File(root, "bundles/stable-42").exists())
    }

    @Test fun unpublishedManifestReturnsCurrentWithoutRecordingError() {
        val store = Store(initial())
        val result = ClowdyWebOtaPlugin.missingManifest(404, "dev", 90)!!
        assertEquals("current", result.getString("status"))
        assertEquals("dev", result.getString("channel"))
        assertEquals(90L, result.getLong("version"))
        assertNull(store.state.lastError)
        assertTrue(ClowdyWebOtaPlugin.missingManifest(404, "stable", null)!!.isNull("version"))
        assertNull(ClowdyWebOtaPlugin.missingManifest(500, "dev", 90))
        assertNull(ClowdyWebOtaPlugin.missingManifest(200, "dev", 90))
    }

    @Test fun recreationDoesNotCountAsAnotherProcessBoot() {
        val root = temp.newFolder()
        val path = bundle(root, "stable-42")
        val store = Store(initial().copy(activePath = path, activeVersion = 42, activeChannel = "stable",
            pendingVersion = 42, pendingChannel = "stable"))
        val manager = WebOtaManager(root, store)
        val guard = java.util.concurrent.atomic.AtomicBoolean(false)
        manager.prepareOnce("0.2.0", 1, guard)
        manager.prepareOnce("0.2.0", 1, guard)
        assertEquals(1, store.state.pendingAttempts)
        assertTrue(store.state.blocked.isEmpty())
        assertTrue(manager.rollbackIfPending(path))
        guard.set(false)
        manager.prepareOnce("0.2.0", 1, guard)
        assertNull(store.state.activePath)
    }

    @Test fun channelSelectionImmediatelyCancelsOtherChannelReadyBundle() {
        listOf(false, true).forEach { bundled ->
            val root = temp.newFolder()
            val running = if (bundled) null else bundle(root, "stable-10")
            val store = Store(initial().copy(activePath = running, activeVersion = if (bundled) null else 10,
                activeChannel = if (bundled) null else "stable"))
            var capacitorPath: String? = "unchanged"
            val manager = WebOtaManager(root, store) { capacitorPath = it }
            val zip = archive(mapOf("index.html" to index))
            val staging = File(root, "staging")
            val manifest = manifest(zip).copy(channel = "dev")
            WebOtaZip.extract(zip, staging, manifest)
            manager.activate(staging, manifest)
            val revision = WebOtaManager.channelRevision.get()
            manager.changeChannel("stable")
            assertNull(store.state.readyVersion)
            assertNull(store.state.pendingVersion)
            assertEquals(running, store.state.activePath)
            assertEquals(running, capacitorPath)
            reject { manager.activate(staging, manifest, revision = revision) }
            manager.prepare("0.2.0", 1)
            assertEquals(running, store.state.activePath)
        }
    }

    @Test fun bundledStableVersionIsFloorUnlessDowngradeOrDevIsExplicit() {
        val store = Store(initial())
        val manager = WebOtaManager(temp.newFolder(), store, bundledWebVersion = 100)
        assertEquals(100L, manager.versionFloor("stable", false))
        assertNull(manager.versionFloor("dev", false))
        assertNull(manager.versionFloor("stable", true))
        assertNull(WebOtaManager(temp.newFolder(), store).versionFloor("stable", false))
        store.state = store.state.copy(activeVersion = 42, activeChannel = "stable")
        assertNull(manager.versionFloor("stable", false))
    }

    @Test fun verifiedRetainedBundleIsReusedWithoutArchiveDownload() {
        val root = temp.newFolder()
        val store = Store(initial())
        val manager = WebOtaManager(root, store)
        val zip = archive(mapOf("index.html" to index))
        val manifest = manifest(zip)
        val staging = File(root, "staging")
        WebOtaZip.extract(zip, staging, manifest)
        manager.activate(staging, manifest, "signed manifest body")
        val retained = manager.applied()!!
        manager.confirmBoot(retained)
        assertTrue(manager.reuse(manifest, "signed manifest body", staging))
        assertArrayEquals(index, File(staging, "index.html").readBytes())
        staging.deleteRecursively()
        assertFalse(manager.reuse(manifest, "different signed body", staging))
        File(retained, "index.html").writeText("tampered")
        assertFalse(manager.reuse(manifest, "signed manifest body", staging))
        assertFalse(staging.exists())
    }

    @Test fun successfulCheckClearsPreviousError() {
        val store = Store(initial().copy(lastError = "Offline"))
        val manager = WebOtaManager(temp.newFolder(), store)
        manager.success()
        assertNull(store.state.lastError)
        assertEquals("stable", store.state.channel)
    }

    @Test fun rendererCrashRollsBackImmediatelyOnlyForLoadedPendingBundle() {
        val root = temp.newFolder()
        val active = bundle(root, "dev-42")
        val store = Store(initial().copy(activePath = active, activeVersion = 42, activeChannel = "dev",
            pendingVersion = 42, pendingChannel = "dev"))
        val manager = WebOtaManager(root, store)
        assertFalse(manager.rollbackIfPending("old-page"))
        assertTrue(manager.rollbackIfPending(active))
        assertNull(store.state.activePath)
        assertEquals(setOf("dev:42"), store.state.blocked)
        assertFalse(File(active).exists())
        assertFalse(manager.rollbackIfPending(active))
    }

    @Test fun reloadCountsAsFirstBootAndNextUnconfirmedStartupRollsBack() {
        val root = temp.newFolder()
        val active = bundle(root, "stable-42")
        val store = Store(initial().copy(activePath = active, activeVersion = 42, activeChannel = "stable",
            pendingVersion = 42, pendingChannel = "stable", readyVersion = 42, readyChannel = "stable"))
        val manager = WebOtaManager(root, store)
        manager.applied()
        manager.prepare("0.2.0", 1)
        assertNull(store.state.activePath)
        assertEquals(setOf("stable:42"), store.state.blocked)
    }

    @Test fun downloadOriginsRequireExactHttpsHosts() {
        listOf("https://github.com/reforma-ai/clowdy", "https://release-assets.githubusercontent.com/a",
            "https://objects.githubusercontent.com/b").forEach { assertTrue(ClowdyWebOtaPlugin.allowed(it.toHttpUrl())) }
        listOf("http://github.com/a", "https://github.com.evil.test/a", "https://evil.test/github.com",
            "https://github.com:444/a", "https://user@github.com/a").forEach {
            assertFalse(ClowdyWebOtaPlugin.allowed(it.toHttpUrl()))
        }
    }
}
