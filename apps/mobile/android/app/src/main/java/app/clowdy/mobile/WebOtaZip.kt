package app.clowdy.mobile

import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.zip.ZipInputStream

internal object WebOtaZip {
    const val MAX_ENTRIES = 5000
    const val MAX_FILE_SIZE = 32L * 1024 * 1024
    const val MAX_TOTAL_SIZE = 128L * 1024 * 1024

    fun validatePath(path: String) {
        require(path.isNotEmpty() && !path.startsWith('/') && !path.contains('\\') &&
            !path.contains(':') && path.none { it.isISOControl() } &&
            path.split('/').none { it.isEmpty() || it == "." || it == ".." }) { "Unsafe OTA file path" }
    }

    fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it.toInt() and 255) }

    /** Enforce bounds while streaming, including when the server omits Content-Length. */
    fun saveVerified(input: InputStream, destination: File, expected: WebOtaFile) {
        require(expected.size in 0..MAX_TOTAL_SIZE) { "OTA file is too large" }
        val digest = MessageDigest.getInstance("SHA-256")
        var size = 0L
        destination.outputStream().buffered().use { output ->
            val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                size += count
                require(size <= expected.size) { "OTA file exceeds its published size" }
                digest.update(buffer, 0, count)
                output.write(buffer, 0, count)
            }
        }
        require(size == expected.size && hex(digest.digest()) == expected.sha256) { "OTA size or checksum mismatch" }
    }

    /** ZipInputStream hides Unix attributes. Check central metadata too, rejecting symlinks and ZIP64. */
    private fun validateCentralDirectory(archive: File): Set<String> = RandomAccessFile(archive, "r").use { zip ->
        fun u16(): Int = zip.readUnsignedByte() or (zip.readUnsignedByte() shl 8)
        fun u32(): Long = u16().toLong() or (u16().toLong() shl 16)
        require(zip.length() >= 22) { "Invalid ZIP archive" }
        var end = zip.length() - 22
        val first = maxOf(0, zip.length() - 65557)
        while (end >= first) {
            zip.seek(end)
            if (u32() == 0x06054b50L) {
                zip.seek(end + 20)
                if (end + 22 + u16() == zip.length()) break
            }
            end--
        }
        require(end >= first) { "Missing ZIP directory" }
        zip.seek(end + 4)
        require(u16() == 0 && u16() == 0) { "Multipart ZIP is unsupported" }
        val diskCount = u16()
        val count = u16()
        val directorySize = u32()
        val directoryOffset = u32()
        require(count in 1..MAX_ENTRIES && count == diskCount &&
            directoryOffset + directorySize == end) { "Invalid ZIP directory bounds" }
        zip.seek(directoryOffset)
        val names = mutableSetOf<String>()
        repeat(count) {
            val start = zip.filePointer
            require(start + 46 <= end && u32() == 0x02014b50L) { "Invalid ZIP directory entry" }
            u16() // Creator version and OS, external Unix mode is checked regardless of creator OS.
            u16()
            val flags = u16()
            val method = u16()
            require(flags and 1 == 0 && method in setOf(0, 8)) { "Unsupported ZIP encoding" }
            zip.seek(start + 20)
            val compressed = u32()
            val uncompressed = u32()
            require(compressed <= MAX_TOTAL_SIZE && uncompressed <= MAX_FILE_SIZE) { "ZIP entry is too large" }
            val nameSize = u16()
            val extraSize = u16()
            val commentSize = u16()
            require(u16() == 0) { "Multipart ZIP is unsupported" }
            u16()
            val attributes = u32()
            val mode = ((attributes ushr 16) and 0xf000).toInt()
            require(mode == 0 || mode == 0x8000) { "ZIP links and special files are forbidden" }
            require(u32() < directoryOffset) { "Invalid ZIP local entry offset" }
            require(start + 46 + nameSize + extraSize + commentSize <= end) { "Invalid ZIP entry bounds" }
            val nameBytes = ByteArray(nameSize)
            zip.readFully(nameBytes)
            val name = String(nameBytes, Charsets.UTF_8)
            validatePath(name)
            require(names.add(name)) { "Duplicate ZIP directory entry" }
            zip.seek(start + 46 + nameSize + extraSize + commentSize)
        }
        require(zip.filePointer == end) { "Invalid ZIP directory size" }
        names
    }

    fun extract(archive: File, destination: File, manifest: WebOtaManifest) {
        // Recheck the stored archive before parsing any ZIP entry.
        require(archive.length() == manifest.archive.size) { "OTA archive size mismatch" }
        val digest = MessageDigest.getInstance("SHA-256")
        archive.inputStream().use { input ->
            val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        require(hex(digest.digest()) == manifest.archive.sha256) { "OTA archive checksum mismatch" }
        val centralNames = validateCentralDirectory(archive)
        require(!destination.exists() && destination.mkdirs()) { "Could not create OTA staging directory" }
        try {
            val seen = mutableSetOf<String>()
            var entries = 0
            var total = 0L
            ZipInputStream(archive.inputStream().buffered()).use { zip ->
                while (true) {
                    val entry = zip.nextEntry ?: break
                    require(++entries <= MAX_ENTRIES) { "Too many ZIP entries" }
                    // The publisher writes files only. Directory/symlink metadata is never materialized.
                    require(!entry.isDirectory) { "Unlisted OTA directory" }
                    validatePath(entry.name)
                    require(seen.add(entry.name)) { "Duplicate ZIP entry" }
                    val expected = manifest.files[entry.name] ?: error("Unlisted OTA file")
                    require(expected.size <= MAX_FILE_SIZE) { "OTA file is too large" }
                    total += expected.size
                    require(total <= MAX_TOTAL_SIZE) { "OTA bundle is too large" }
                    val file = File(destination, entry.name)
                    require(file.canonicalPath.startsWith(destination.canonicalPath + File.separator)) { "Unsafe OTA path" }
                    require(file.parentFile!!.isDirectory || file.parentFile!!.mkdirs()) { "Could not create OTA directory" }
                    saveVerified(zip, file, expected)
                    zip.closeEntry()
                }
            }
            require(seen == manifest.files.keys && seen == centralNames) { "Missing OTA files" }
        } catch (error: Exception) {
            destination.deleteRecursively()
            throw error
        }
    }
}
