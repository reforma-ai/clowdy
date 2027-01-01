import Compression
import Foundation

/// Extracts a bundle archive that holds exactly the files its signed manifest lists.
///
/// Only what the publisher writes is supported: one disk, no ZIP64, no encryption, stored or deflated regular files.
/// The central directory is the single source of truth, and every local header has to agree with it.
enum WebOtaZip {
    private struct Entry {
        let name: String
        let nameBytes: Data
        let method: Int
        let compressedSize: Int
        let size: Int
        let headerOffset: Int
    }

    private static let malformed = WebOtaError("The update archive is malformed")
    private static let mismatch = WebOtaError("The update archive does not match its manifest")

    /// Writes the files under `directory`, which must not exist yet. On an error the caller discards the directory.
    static func extract(_ archive: URL, manifest: WebOtaManifest, to directory: URL) throws {
        let data = try Data(contentsOf: archive, options: .mappedIfSafe)
        guard data.count == manifest.archive.size, WebOtaCrypto.sha256(data) == manifest.archive.sha256 else {
            throw WebOtaError("The downloaded update is damaged")
        }

        let (entries, directoryOffset) = try centralDirectory(data)
        var files: [Entry] = []
        var seen = Set<String>()
        for entry in entries {
            guard seen.insert(entry.name).inserted else { throw malformed }
            if entry.name.hasSuffix("/") {
                // A folder entry carries nothing, and is fine only above a file the manifest lists.
                guard WebOtaManifest.isSafePath(String(entry.name.dropLast())), entry.size == 0,
                    manifest.files.keys.contains(where: { $0.hasPrefix(entry.name) })
                else { throw mismatch }
                continue
            }
            guard WebOtaManifest.isSafePath(entry.name), let listed = manifest.files[entry.name],
                listed.size == entry.size
            else { throw mismatch }
            files.append(entry)
        }
        // Names are unique and all listed, so an equal count means that none is missing.
        guard files.count == manifest.files.count else { throw mismatch }

        let manager = FileManager.default
        try manager.createDirectory(at: directory, withIntermediateDirectories: false)
        for entry in files {
            try autoreleasepool {
                let content = try contents(of: entry, in: data, before: directoryOffset)
                guard let listed = manifest.files[entry.name], content.count == listed.size,
                    WebOtaCrypto.sha256(content) == listed.sha256
                else { throw mismatch }
                let target = directory.appendingPathComponent(entry.name, isDirectory: false)
                try manager.createDirectory(
                    at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
                try content.write(to: target, options: .withoutOverwriting)
            }
        }
    }

    // MARK: Central directory

    private static func centralDirectory(_ data: Data) throws -> (entries: [Entry], offset: Int) {
        let end = try endRecord(data)
        let count = try data.uint16(end + 10)
        let size = try data.uint32(end + 12)
        let offset = try data.uint32(end + 16)
        guard try data.uint16(end + 4) == 0, try data.uint16(end + 6) == 0, try data.uint16(end + 8) == count else {
            throw malformed
        }
        // ZIP64 puts 0xFFFF and 0xFFFFFFFF here, which these checks refuse as well.
        guard count <= WebOtaManifest.maxFiles, offset + size == end else { throw malformed }

        var entries: [Entry] = []
        entries.reserveCapacity(count)
        var total = 0
        var position = offset
        for _ in 0..<count {
            guard position + 46 <= end, try data.uint32(position) == 0x0201_4b50 else { throw malformed }
            let flags = try data.uint16(position + 8)
            // Encrypted (0), patched data (5), strong encryption (6) and a masked directory (13).
            guard flags & 0b10_0000_0110_0001 == 0 else {
                throw WebOtaError("The update archive has an unsupported entry")
            }
            let method = try data.uint16(position + 10)
            let compressedSize = try data.uint32(position + 20)
            let uncompressedSize = try data.uint32(position + 24)
            let nameLength = try data.uint16(position + 28)
            let extraLength = try data.uint16(position + 30)
            let commentLength = try data.uint16(position + 32)
            let disk = try data.uint16(position + 34)
            let attributes = try data.uint32(position + 38)
            let headerOffset = try data.uint32(position + 42)
            let next = position + 46 + nameLength + extraLength + commentLength
            guard disk == 0, next <= end, uncompressedSize <= WebOtaManifest.maxFileSize else { throw malformed }
            total += uncompressedSize
            guard total <= WebOtaManifest.maxTotalSize else { throw malformed }

            let nameBytes = try data.slice(position + 46, nameLength)
            guard let name = String(data: nameBytes, encoding: .utf8) else { throw malformed }
            // The Unix file type: none (0), a folder or a regular file. A link or a device is never extracted.
            let type = (attributes >> 16) & 0o170000
            guard type == 0 || type == (name.hasSuffix("/") ? 0o040000 : 0o100000) else {
                throw WebOtaError("The update archive has an unsupported entry")
            }
            entries.append(
                Entry(
                    name: name, nameBytes: nameBytes, method: method, compressedSize: compressedSize,
                    size: uncompressedSize, headerOffset: headerOffset))
            position = next
        }
        guard position == end else { throw malformed }
        return (entries, offset)
    }

    /// The end record is last in the file, before a comment of at most 65535 bytes.
    private static func endRecord(_ data: Data) throws -> Int {
        var position = data.count - 22
        let lowest = max(0, position - 0xffff)
        while position >= lowest {
            if try data.uint32(position) == 0x0605_4b50,
                try position + 22 + data.uint16(position + 20) == data.count
            {
                return position
            }
            position -= 1
        }
        throw malformed
    }

    // MARK: File data

    private static func contents(of entry: Entry, in data: Data, before limit: Int) throws -> Data {
        let header = entry.headerOffset
        guard header + 30 <= limit, try data.uint32(header) == 0x0403_4b50,
            try data.uint16(header + 6) & 1 == 0, try data.uint16(header + 8) == entry.method
        else { throw malformed }
        let nameLength = try data.uint16(header + 26)
        let start = try header + 30 + nameLength + data.uint16(header + 28)
        guard start + entry.compressedSize <= limit, try data.slice(header + 30, nameLength) == entry.nameBytes else {
            throw malformed
        }
        let packed = try data.slice(start, entry.compressedSize)
        switch entry.method {
        case 0:
            guard entry.compressedSize == entry.size else { throw malformed }
            return packed
        case 8:
            return try inflate(packed, size: entry.size)
        default:
            throw WebOtaError("The update archive has an unsupported entry")
        }
    }

    /// `COMPRESSION_ZLIB` is raw DEFLATE, without the zlib header, which is what a ZIP holds.
    private static func inflate(_ packed: Data, size: Int) throws -> Data {
        guard !packed.isEmpty else { throw malformed }
        // One byte of room past the declared size shows a stream that holds more than it says.
        var output = Data(count: size + 1)
        let written = output.withUnsafeMutableBytes { (target: UnsafeMutableRawBufferPointer) -> Int in
            packed.withUnsafeBytes { (source: UnsafeRawBufferPointer) -> Int in
                guard let target = target.bindMemory(to: UInt8.self).baseAddress,
                    let source = source.bindMemory(to: UInt8.self).baseAddress
                else { return -1 }
                return compression_decode_buffer(target, size + 1, source, packed.count, nil, COMPRESSION_ZLIB)
            }
        }
        guard written == size else { throw malformed }
        output.removeLast()
        return output
    }
}

/// Bounds-checked little-endian reads, by offset from the start of the data.
extension Data {
    fileprivate func slice(_ offset: Int, _ length: Int) throws -> Data {
        guard offset >= 0, length >= 0, offset <= count, length <= count - offset else {
            throw WebOtaError("The update archive is malformed")
        }
        return subdata(in: (startIndex + offset)..<(startIndex + offset + length))
    }

    private func byte(_ offset: Int) throws -> Int {
        guard offset >= 0, offset < count else { throw WebOtaError("The update archive is malformed") }
        return Int(self[startIndex + offset])
    }

    fileprivate func uint16(_ offset: Int) throws -> Int {
        try byte(offset) | byte(offset + 1) << 8
    }

    fileprivate func uint32(_ offset: Int) throws -> Int {
        try uint16(offset) | uint16(offset + 2) << 16
    }
}
