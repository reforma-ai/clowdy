package app.clowdy.mobile

import org.json.JSONObject
import java.math.BigInteger

internal data class WebOtaFile(val size: Long, val sha256: String)
internal data class WebOtaManifest(
    val version: Long,
    val channel: String,
    val minShell: String,
    val archiveName: String,
    val archive: WebOtaFile,
    val files: Map<String, WebOtaFile>
) {
    companion object {
        private val sha256 = Regex("[a-f0-9]{64}")
        private val semver = Regex("[0-9]+\\.[0-9]+\\.[0-9]+")
        const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

        fun integer(json: JSONObject, name: String, min: Long, max: Long): Long {
            val value = json.get(name)
            require(value is Int || value is Long) { "Invalid $name" }
            return (value as Number).toLong().also { require(it in min..max) { "Invalid $name" } }
        }

        private fun metadata(json: JSONObject, max: Long): WebOtaFile {
            val hash = json.getString("sha256")
            require(sha256.matches(hash)) { "Invalid OTA checksum" }
            return WebOtaFile(integer(json, "size", 0, max), hash)
        }

        fun parse(body: String, requestedChannel: String): WebOtaManifest {
            require(requestedChannel in setOf("stable", "dev")) { "Invalid OTA channel" }
            val json = JSONObject(body)
            require(integer(json, "format", 1, 1) == 1L && json.getString("target") == "mobile" &&
                json.getString("channel") == requestedChannel) { "Wrong OTA manifest domain" }
            val version = integer(json, "version", 1, MAX_SAFE_INTEGER)
            val minShell = json.getString("minShell")
            require(semver.matches(minShell)) { "Invalid minimum shell version" }
            val archive = json.getJSONObject("archive")
            val name = archive.getString("name")
            require(name == "mobile-bundle-$version.zip") { "Invalid OTA archive name" }
            val entries = json.getJSONObject("files")
            require(entries.length() in 1..WebOtaZip.MAX_ENTRIES && entries.has("index.html")) { "Invalid OTA file list" }
            val files = entries.keys().asSequence().associateWith { path ->
                WebOtaZip.validatePath(path)
                metadata(entries.getJSONObject(path), WebOtaZip.MAX_FILE_SIZE)
            }
            require(files.values.sumOf { it.size } <= WebOtaZip.MAX_TOTAL_SIZE) { "OTA bundle is too large" }
            val archiveInfo = metadata(archive, WebOtaZip.MAX_TOTAL_SIZE)
            require(archiveInfo.size > 0) { "Empty OTA archive" }
            return WebOtaManifest(version, requestedChannel, minShell, name, archiveInfo, files)
        }

        fun compareShell(a: String, b: String): Int {
            require(semver.matches(a) && semver.matches(b)) { "Invalid shell version" }
            a.split('.').zip(b.split('.')).forEach { (x, y) ->
                val compared = BigInteger(x).compareTo(BigInteger(y))
                if (compared != 0) return compared
            }
            return 0
        }

        fun shouldInstall(version: Long, channel: String, activeVersion: Long?, activeChannel: String?,
                          allowDowngrade: Boolean, blocked: Set<String>): Boolean =
            "$channel:$version" !in blocked && (activeVersion == null || channel != activeChannel ||
                version > activeVersion || (allowDowngrade && version != activeVersion))
    }
}
