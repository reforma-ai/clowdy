import ActivityKit
import Foundation

public struct QuestionCountdown: Codable, Hashable, Sendable {
    public var from: Double
    public var at: Double
    public var sampledAt: Double?
}

public struct ClowdyActivityAttributes: ActivityAttributes, Sendable {
    /// Mirrors `NativeIslandEntry` in `packages/app/src/bridge/nativeActivity.ts`: a row ready to draw.
    public struct Entry: Codable, Hashable, Sendable {
        public struct Progress: Codable, Hashable, Sendable {
            public var completed: Int
            public var total: Int
        }

        public var id: String
        public var title: String
        public var kind: String // "chat", "subagent"
        public var engine: String?
        public var depth: Int
        public var space: String?
        public var tone: String // "success", "warning", "danger", "accent", "neutral"
        public var ring: Bool
        public var live: Bool
        public var autoAnswer: QuestionCountdown?
        public var progress: Progress?
        public var projectId: String
        public var chatId: String
    }

    /// Mirrors `NativeIslandGroup`, with the picture as a file the widget may read.
    public struct Group: Codable, Hashable, Sendable {
        public struct Icon: Codable, Hashable, Sendable {
            public var hue: Int?
            public var personal: Bool?
        }

        public var title: String
        public var waiting: Bool
        public var icon: Icon?
        public var iconPath: String?
        public var entries: [Entry]
    }

    public struct ContentState: Codable, Hashable, Sendable {
        public var working: Int
        public var unread: Int
        public var attention: Int
        public var drafts: Int
        public var headline: String
        public var groups: [Group]
        public var autoAnswer: QuestionCountdown?

        public init(
            working: Int, unread: Int, attention: Int, drafts: Int, headline: String, groups: [Group],
            autoAnswer: QuestionCountdown? = nil
        ) {
            self.working = working
            self.unread = unread
            self.attention = attention
            self.drafts = drafts
            self.headline = headline
            self.groups = groups
            self.autoAnswer = autoAnswer
        }

        /// An activity can outlive an update of the app, so a state of an earlier version still opens.
        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            working = try container.decode(Int.self, forKey: .working)
            unread = try container.decode(Int.self, forKey: .unread)
            attention = try container.decode(Int.self, forKey: .attention)
            drafts = try container.decode(Int.self, forKey: .drafts)
            headline = try container.decode(String.self, forKey: .headline)
            groups = try container.decodeIfPresent([Group].self, forKey: .groups) ?? []
            autoAnswer = try container.decodeIfPresent(QuestionCountdown.self, forKey: .autoAnswer)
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
        public var projectHue: Int
        public var projectPersonal: Bool
        public var projectIconPath: String
        public var projectId: String
        public var chatId: String
        public var autoAnswer: QuestionCountdown?

        public init(
            kind: String,
            title: String,
            subtitle: String,
            projectName: String = "",
            projectHue: Int = -1,
            projectPersonal: Bool = false,
            projectIconPath: String = "",
            projectId: String = "",
            chatId: String = "",
            autoAnswer: QuestionCountdown? = nil
        ) {
            self.kind = kind
            self.title = title
            self.subtitle = subtitle
            self.projectName = projectName
            self.projectHue = projectHue
            self.projectPersonal = projectPersonal
            self.projectIconPath = projectIconPath
            self.projectId = projectId
            self.chatId = chatId
            self.autoAnswer = autoAnswer
        }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            kind = try container.decode(String.self, forKey: .kind)
            title = try container.decode(String.self, forKey: .title)
            subtitle = try container.decode(String.self, forKey: .subtitle)
            projectName = try container.decodeIfPresent(String.self, forKey: .projectName) ?? ""
            projectHue = try container.decodeIfPresent(Int.self, forKey: .projectHue) ?? -1
            projectPersonal = try container.decodeIfPresent(Bool.self, forKey: .projectPersonal) ?? false
            projectIconPath = try container.decodeIfPresent(String.self, forKey: .projectIconPath) ?? ""
            autoAnswer = try container.decodeIfPresent(QuestionCountdown.self, forKey: .autoAnswer)
            projectId = try container.decodeIfPresent(String.self, forKey: .projectId) ?? ""
            chatId = try container.decodeIfPresent(String.self, forKey: .chatId) ?? ""
        }
    }

    public var urlScheme: String

    public init(urlScheme: String = "clowdy") {
        self.urlScheme = urlScheme
    }
}
