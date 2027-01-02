import Foundation
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        self.contentHandler = contentHandler
        guard let mutable = request.content.mutableCopy() as? UNMutableNotificationContent else {
            contentHandler(request.content)
            return
        }
        self.bestAttemptContent = mutable

        let userInfo = mutable.userInfo
        let kind = userInfo["kind"] as? String
        if kind == "ssh-approval" {
            contentHandler(mutable)
            return
        }
        guard let chatId = userInfo["chatId"] as? String, !chatId.isEmpty else {
            contentHandler(mutable)
            return
        }
        let projectId = userInfo["projectId"] as? String
        let machineId = userInfo["machineId"] as? String
        let space = (userInfo["space"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            ?? (mutable.subtitle.isEmpty ? nil : mutable.subtitle)

        let updated = SpaceNotificationIcons.applyCommunicationStyle(
            to: mutable,
            title: mutable.title,
            body: mutable.body,
            spaceName: space,
            machineId: machineId,
            projectId: projectId,
            chatId: chatId
        )
        contentHandler(updated)
    }

    override func serviceExtensionTimeWillExpire() {
        if let contentHandler, let bestAttemptContent {
            contentHandler(bestAttemptContent)
        }
    }
}
