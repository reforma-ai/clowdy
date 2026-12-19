import ActivityKit
import Foundation

public struct ClowdyActivityAttributes: ActivityAttributes, Sendable {
    public struct Entry: Codable, Hashable, Sendable {
        public var id: String
        public var projectId: String
        public var chatId: String
        public var title: String
        public var project: String
        public var status: String // "working", "inside", "unread", "attention", "idle"
        public var draft: Bool

        public init(
            id: String,
            projectId: String = "",
            chatId: String = "",
            title: String,
            project: String,
            status: String,
            draft: Bool
        ) {
            self.id = id
            self.projectId = projectId
            self.chatId = chatId
            self.title = title
            self.project = project
            self.status = status
            self.draft = draft
        }
    }

    public struct ContentState: Codable, Hashable, Sendable {
        public var working: Int
        public var unread: Int
        public var attention: Int
        public var drafts: Int
        public var headline: String
        public var entries: [Entry]

        public init(
            working: Int,
            unread: Int,
            attention: Int,
            drafts: Int,
            headline: String,
            entries: [Entry]
        ) {
            self.working = working
            self.unread = unread
            self.attention = attention
            self.drafts = drafts
            self.headline = headline
            self.entries = entries
        }
    }

    public var spaceName: String
    public var urlScheme: String

    public init(spaceName: String, urlScheme: String = "clowdy") {
        self.spaceName = spaceName
        self.urlScheme = urlScheme
    }
}

public struct ClowdyAlertAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var kind: String // "completion", "attention", "failure"
        public var title: String
        public var subtitle: String
        public var projectName: String
        public var projectId: String
        public var chatId: String

        public init(
            kind: String,
            title: String,
            subtitle: String,
            projectName: String = "",
            projectId: String = "",
            chatId: String = ""
        ) {
            self.kind = kind
            self.title = title
            self.subtitle = subtitle
            self.projectName = projectName
            self.projectId = projectId
            self.chatId = chatId
        }
    }

    public var urlScheme: String

    public init(urlScheme: String = "clowdy") {
        self.urlScheme = urlScheme
    }
}
