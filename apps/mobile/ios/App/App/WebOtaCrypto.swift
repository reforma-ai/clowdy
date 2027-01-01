import CryptoKit
import Foundation

struct WebOtaError: LocalizedError, Equatable {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

enum WebOtaChannel: String, Codable, Sendable {
    case stable
    case dev
}

enum WebOtaCrypto {
    /// The DER header of an Ed25519 SubjectPublicKeyInfo. The 32 key bytes follow it.
    private static let ed25519SpkiHeader = Data([
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ])

    /// Reads a PEM public key, given as it is or Base64-encoded to fit in one Info.plist line.
    static func publicKey(_ text: String) throws -> Curve25519.Signing.PublicKey {
        let invalid = WebOtaError("The update key in this app is invalid")
        let begin = "-----BEGIN PUBLIC KEY-----"
        let end = "-----END PUBLIC KEY-----"
        var pem = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !pem.hasPrefix(begin) {
            guard let decoded = Data(base64Encoded: withoutWhitespace(pem)),
                let inner = String(data: decoded, encoding: .utf8)
            else { throw invalid }
            pem = inner.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard pem.hasPrefix(begin), pem.hasSuffix(end), pem.count > begin.count + end.count,
            let der = Data(base64Encoded: withoutWhitespace(String(pem.dropFirst(begin.count).dropLast(end.count)))),
            der.count == ed25519SpkiHeader.count + 32, der.starts(with: ed25519SpkiHeader)
        else { throw invalid }
        do {
            return try Curve25519.Signing.PublicKey(rawRepresentation: Data(der.suffix(32)))
        } catch { throw invalid }
    }

    static func sha256(_ data: Data) -> String { hex(SHA256.hash(data: data)) }

    private static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { byte in
            let digits = String(byte, radix: 16)
            return digits.count == 1 ? "0" + digits : digits
        }.joined()
    }

    private static func withoutWhitespace(_ text: String) -> String {
        String(text.filter { !$0.isWhitespace })
    }
}

/// What a release signs: the same envelope as the desktop bundle, bound to `target: "mobile"` and one channel.
struct WebOtaManifest: Decodable, Sendable {
    struct File: Decodable, Sendable {
        let sha256: String
        let size: Int
    }
    struct Archive: Decodable, Sendable {
        let name: String
        let sha256: String
        let size: Int
    }
    private struct Envelope: Decodable {
        let body: String
        let signature: String
    }

    static let maxFiles = 5000
    static let maxFileSize = 32 * 1024 * 1024
    static let maxTotalSize = 128 * 1024 * 1024

    let format: Int
    let target: String
    let channel: WebOtaChannel
    let version: Int
    let minShell: String
    let archive: Archive
    let files: [String: File]

    /// The manifest inside a signed envelope. The signature is checked before anything in the body is read.
    static func open(_ envelope: Data, publicKey: String, channel: WebOtaChannel) throws -> WebOtaManifest {
        let key = try WebOtaCrypto.publicKey(publicKey)
        guard let signed = try? JSONDecoder().decode(Envelope.self, from: envelope) else {
            throw WebOtaError("The update manifest is malformed")
        }
        guard let signature = Data(base64Encoded: signed.signature), signature.count == 64,
            key.isValidSignature(signature, for: Data(signed.body.utf8))
        else { throw WebOtaError("The update manifest is not signed by the release key") }
        guard let manifest = try? JSONDecoder().decode(WebOtaManifest.self, from: Data(signed.body.utf8)) else {
            throw WebOtaError("The update manifest is malformed")
        }
        try manifest.validate(channel: channel)
        return manifest
    }

    private func validate(channel expected: WebOtaChannel) throws {
        guard format == 1, target == "mobile", channel == expected else {
            throw WebOtaError("The update manifest is for another app or channel")
        }
        let valid =
            (1...9_007_199_254_740_991).contains(version)
            && WebOtaShellVersion(minShell) != nil
            && archive.name == "mobile-bundle-\(version).zip"
            && Self.isHash(archive.sha256)
            && (1...Self.maxTotalSize).contains(archive.size)
            && files["index.html"] != nil
            && files.count <= Self.maxFiles
            && files.allSatisfy { path, file in
                Self.isSafePath(path) && Self.isHash(file.sha256) && (0...Self.maxFileSize).contains(file.size)
            }
        // Every size is capped above, so the sum cannot overflow.
        guard valid, files.values.reduce(0, { $0 + $1.size }) <= Self.maxTotalSize else {
            throw WebOtaError("The update manifest is malformed")
        }
    }

    private static func isHash(_ text: String) -> Bool {
        text.utf8.count == 64 && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    /// A relative `/`-separated path that stays inside the bundle's folder.
    static func isSafePath(_ path: String) -> Bool {
        guard !path.isEmpty, path.utf8.count <= 1024,
            !path.unicodeScalars.contains(where: { $0 == "\\" || $0 == ":" || $0.value < 0x20 || $0.value == 0x7f })
        else { return false }
        return path.split(separator: "/", omittingEmptySubsequences: false)
            .allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
    }
}

/// `major.minor.patch`, compared by number.
struct WebOtaShellVersion: Comparable, Sendable {
    private let parts: [Int]

    init?(_ text: String) {
        let pieces = text.split(separator: ".", omittingEmptySubsequences: false)
        let numbers = pieces.compactMap { piece in
            !piece.isEmpty && piece.utf8.allSatisfy({ (48...57).contains($0) }) ? Int(piece) : nil
        }
        guard pieces.count == 3, numbers.count == 3 else { return nil }
        parts = numbers
    }

    static func < (left: WebOtaShellVersion, right: WebOtaShellVersion) -> Bool {
        left.parts.lexicographicallyPrecedes(right.parts)
    }
}
