import ActivityKit
import Foundation

public struct ClowdyActivityAttributes: ActivityAttributes {
    public struct Entry: Codable, Hashable {
        public var id: String
        public var title: String
        public var project: String
        public var status: String // "working", "inside", "unread", "attention", "idle"
        public var draft: Bool

        public init(id: String, title: String, project: String, status: String, draft: Bool) {
            self.id = id
            self.title = title
            self.project = project
            self.status = status
            self.draft = draft
        }
    }

    public struct ContentState: Codable, Hashable {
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

    public init(spaceName: String) {
        self.spaceName = spaceName
    }
}
