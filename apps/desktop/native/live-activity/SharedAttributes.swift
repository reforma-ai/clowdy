import ActivityKit
import Foundation

public struct ClowdyActivityAttributes: ActivityAttributes, Sendable {
    public struct Entry: Codable, Hashable, Sendable {
        public var id: String
        public var projectId: String
        public var chatId: String
        public var title: String
        public var kind: String // "chat", "subagent"
        public var engine: String
        public var depth: Int
        public var project: String
        public var projectHue: Int
        public var projectPersonal: Bool
        public var status: String // "working", "inside", "unread", "attention", "idle"
        public var draft: Bool

        public init(
            id: String,
            projectId: String = "",
            chatId: String = "",
            title: String,
            kind: String = "chat",
            engine: String = "",
            depth: Int = 0,
            project: String,
            projectHue: Int = -1,
            projectPersonal: Bool = false,
            status: String,
            draft: Bool
        ) {
            self.id = id
            self.projectId = projectId
            self.chatId = chatId
            self.title = title
            self.kind = kind
            self.engine = engine
            self.depth = depth
            self.project = project
            self.projectHue = projectHue
            self.projectPersonal = projectPersonal
            self.status = status
            self.draft = draft
        }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            id = try container.decode(String.self, forKey: .id)
            projectId = try container.decodeIfPresent(String.self, forKey: .projectId) ?? ""
            chatId = try container.decodeIfPresent(String.self, forKey: .chatId) ?? ""
            title = try container.decode(String.self, forKey: .title)
            kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "chat"
            engine = try container.decodeIfPresent(String.self, forKey: .engine) ?? ""
            depth = try container.decodeIfPresent(Int.self, forKey: .depth) ?? 0
            project = try container.decode(String.self, forKey: .project)
            projectHue = try container.decodeIfPresent(Int.self, forKey: .projectHue) ?? -1
            projectPersonal = try container.decodeIfPresent(Bool.self, forKey: .projectPersonal) ?? false
            status = try container.decode(String.self, forKey: .status)
            draft = try container.decodeIfPresent(Bool.self, forKey: .draft) ?? false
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
        public var projectHue: Int
        public var projectPersonal: Bool
        public var projectId: String
        public var chatId: String

        public init(
            kind: String,
            title: String,
            subtitle: String,
            projectName: String = "",
            projectHue: Int = -1,
            projectPersonal: Bool = false,
            projectId: String = "",
            chatId: String = ""
        ) {
            self.kind = kind
            self.title = title
            self.subtitle = subtitle
            self.projectName = projectName
            self.projectHue = projectHue
            self.projectPersonal = projectPersonal
            self.projectId = projectId
            self.chatId = chatId
        }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            kind = try container.decode(String.self, forKey: .kind)
            title = try container.decode(String.self, forKey: .title)
            subtitle = try container.decode(String.self, forKey: .subtitle)
            projectName = try container.decodeIfPresent(String.self, forKey: .projectName) ?? ""
            projectHue = try container.decodeIfPresent(Int.self, forKey: .projectHue) ?? -1
            projectPersonal = try container.decodeIfPresent(Bool.self, forKey: .projectPersonal) ?? false
            projectId = try container.decodeIfPresent(String.self, forKey: .projectId) ?? ""
            chatId = try container.decodeIfPresent(String.self, forKey: .chatId) ?? ""
        }
    }

    public var urlScheme: String

    public init(urlScheme: String = "clowdy") {
        self.urlScheme = urlScheme
    }
}
