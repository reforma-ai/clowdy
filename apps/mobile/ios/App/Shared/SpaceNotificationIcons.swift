import CryptoKit
import Foundation
import Intents
import UIKit
import UserNotifications

/// Shared Space icon disk cache and Communication Notification helper used by both `App` and `NotificationService`.
enum SpaceNotificationIcons {
    static let appGroupId = "group.app.clowdy.mobile"
    static let iconSize: CGFloat = 128
    static let maxPngBytes = 180 * 1024
    static let maxKeysPerCall = 50
    private static let maxCachedFiles = 500
    private static let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
    private static let glyphColor = UIColor(red: 0x26 / 255.0, green: 0x21 / 255.0, blue: 0x2A / 255.0, alpha: 1.0)

    /// Matches `spaceIconCacheKey` in `apps/mobile/src/native/spaceIconCache.ts`.
    static func cacheKey(machineId: String?, projectId: String) -> String {
        "\(machineId ?? "")\0\(projectId)"
    }

    static func sha256Hex(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    static func cacheFileName(for key: String) -> String {
        "\(sha256Hex(key)).png"
    }

    /// Matches `ProjectIcon.tsx` hue hashing bit-for-bit across Unicode scalar values.
    static func spaceHue(_ spaceName: String?) -> Int {
        let trimmed = (spaceName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var hash: UInt32 = 0
        for scalar in trimmed.unicodeScalars {
            hash = hash &* 31 &+ scalar.value
        }
        return Int(hash % 360)
    }

    static func spaceInitial(_ spaceName: String?) -> String {
        let trimmed = (spaceName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = trimmed.first else { return "?" }
        return String(first).localizedUppercase
    }

    static func isValidPng(_ data: Data) -> Bool {
        guard data.count >= pngSignature.count, data.count <= maxPngBytes else { return false }
        return data.prefix(pngSignature.count).elementsEqual(pngSignature)
    }

    private static func cacheDirectory() -> URL? {
        let base = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
            ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
        return base?.appendingPathComponent("space-icons", isDirectory: true)
    }

    static func save(keys: [String], pngData: Data) throws {
        guard !keys.isEmpty, isValidPng(pngData), let dir = cacheDirectory() else { return }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        for key in keys.prefix(maxKeysPerCall) where !key.isEmpty && key.count <= 512 {
            let target = dir.appendingPathComponent(cacheFileName(for: key), isDirectory: false)
            try pngData.write(to: target, options: .atomic)
        }
        prune(directory: dir)
    }

    static func delete(keys: [String]) {
        guard !keys.isEmpty, let dir = cacheDirectory() else { return }
        for key in keys.prefix(maxKeysPerCall) where !key.isEmpty && key.count <= 512 {
            let target = dir.appendingPathComponent(cacheFileName(for: key), isDirectory: false)
            try? FileManager.default.removeItem(at: target)
        }
    }

    private static func prune(directory: URL) {
        let keys: [URLResourceKey] = [.contentModificationDateKey]
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]
        ) else { return }
        let pngs = urls.filter { $0.pathExtension.lowercased() == "png" }
        guard pngs.count > maxCachedFiles else { return }
        let sorted = pngs.sorted { lhs, rhs in
            let lDate = (try? lhs.resourceValues(forKeys: Set(keys)).contentModificationDate) ?? .distantPast
            let rDate = (try? rhs.resourceValues(forKeys: Set(keys)).contentModificationDate) ?? .distantPast
            return lDate < rDate
        }
        for file in sorted.prefix(pngs.count - maxCachedFiles) {
            try? FileManager.default.removeItem(at: file)
        }
    }

    static func loadOrFallbackPngData(machineId: String?, projectId: String?, spaceName: String?) -> Data? {
        if let cached = loadCachedPngData(machineId: machineId, projectId: projectId) {
            return cached
        }
        return renderInitialFallbackPngData(spaceName: spaceName)
    }

    private static func loadCachedPngData(machineId: String?, projectId: String?) -> Data? {
        guard let projectId, !projectId.isEmpty, let dir = cacheDirectory() else { return nil }
        if let machineId, !machineId.isEmpty {
            let exact = dir.appendingPathComponent(cacheFileName(for: cacheKey(machineId: machineId, projectId: projectId)))
            if let data = readValidPng(at: exact) { return data }
        }
        let fallback = dir.appendingPathComponent(cacheFileName(for: cacheKey(machineId: nil, projectId: projectId)))
        return readValidPng(at: fallback)
    }

    private static func readValidPng(at url: URL) -> Data? {
        guard let data = try? Data(contentsOf: url), isValidPng(data) else { return nil }
        return data
    }

    private static func hslColor(hueDegrees: Int, saturation: CGFloat, lightness: CGFloat) -> UIColor {
        let h = CGFloat(((hueDegrees % 360) + 360) % 360)
        let c = (1.0 - abs(2.0 * lightness - 1.0)) * saturation
        let x = c * (1.0 - abs((h / 60.0).truncatingRemainder(dividingBy: 2.0) - 1.0))
        let m = lightness - c / 2.0
        let (r, g, b): (CGFloat, CGFloat, CGFloat)
        switch h {
        case 0..<60: (r, g, b) = (c, x, 0)
        case 60..<120: (r, g, b) = (x, c, 0)
        case 120..<180: (r, g, b) = (0, c, x)
        case 180..<240: (r, g, b) = (0, x, c)
        case 240..<300: (r, g, b) = (x, 0, c)
        default: (r, g, b) = (c, 0, x)
        }
        return UIColor(red: r + m, green: g + m, blue: b + m, alpha: 1.0)
    }

    private static func renderInitialFallbackPngData(spaceName: String?) -> Data? {
        let size = CGSize(width: iconSize, height: iconSize)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        let image = renderer.image { context in
            let rect = CGRect(origin: .zero, size: size)
            context.cgContext.setFillColor(
                hslColor(hueDegrees: spaceHue(spaceName), saturation: 0.52, lightness: 0.78).cgColor
            )
            context.cgContext.fillEllipse(in: rect)

            let text = spaceInitial(spaceName) as NSString
            let attributes: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 58, weight: .semibold),
                .foregroundColor: glyphColor,
            ]
            let textSize = text.size(withAttributes: attributes)
            let textRect = CGRect(
                x: (iconSize - textSize.width) / 2.0,
                y: (iconSize - textSize.height) / 2.0,
                width: textSize.width,
                height: textSize.height
            )
            text.draw(in: textRect, withAttributes: attributes)
        }
        return image.pngData()
    }

    /// Upgrades notification content to an iOS Communication Notification so the Space icon shows on the left with a small Clowdy badge.
    static func applyCommunicationStyle(
        to content: UNMutableNotificationContent,
        title: String,
        body: String,
        spaceName: String?,
        machineId: String?,
        projectId: String?,
        chatId: String
    ) -> UNNotificationContent {
        let conversationId = "chat:\(sha256Hex(cacheKey(machineId: machineId, projectId: chatId)))"
        let avatar = loadOrFallbackPngData(machineId: machineId, projectId: projectId, spaceName: spaceName)
            .map { INImage(imageData: $0) }
        let displayName = title.isEmpty ? "Clowdy" : title
        let sender = INPerson(
            personHandle: INPersonHandle(value: conversationId, type: .unknown),
            nameComponents: nil,
            displayName: displayName,
            image: avatar,
            contactIdentifier: nil,
            customIdentifier: conversationId,
            isMe: false,
            suggestionType: .none
        )
        let intent = INSendMessageIntent(
            recipients: nil,
            outgoingMessageType: .outgoingMessageText,
            content: body,
            speakableGroupName: nil,
            conversationIdentifier: conversationId,
            serviceName: "Clowdy",
            sender: sender,
            attachments: nil
        )
        if let avatar {
            intent.setImage(avatar, forParameterNamed: \.sender)
        }
        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        interaction.donate(completion: nil)

        if let spaceName, !spaceName.isEmpty, content.subtitle.isEmpty {
            content.subtitle = spaceName
        }
        if content.threadIdentifier.isEmpty {
            content.threadIdentifier = conversationId
        }
        do {
            return try content.updating(from: intent)
        } catch {
            return content
        }
    }
}
