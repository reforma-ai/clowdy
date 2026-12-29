// The activity dropdown (`packages/app/src/shell/ActivityStatus.tsx`) drawn by the system in the Dynamic Island.
// The app sends rows that are ready to draw; the sizes here are the dropdown's, but for the row height and the room between groups, since Apple
// cuts the expanded view at about 160 pt (`packages/app/src/features/native-activity/islandGroups.ts` counts on them).
import AppKit
import SwiftUI

private let rowHeight: CGFloat = 26
private let headingHeight: CGFloat = 22
private let iconRoom: CGFloat = 14
/// On both sides of the line between two groups.
private let groupSpacing: CGFloat = 5

enum Tone {
    static let brandAccent = Color(red: 0xd9 / 255.0, green: 0x73 / 255.0, blue: 0x48 / 255.0)
    static let working = Color(red: 0x5c / 255.0, green: 0x9b / 255.0, blue: 0x6c / 255.0)
    static let unread = Color(red: 0xd9 / 255.0, green: 0xa4 / 255.0, blue: 0x41 / 255.0)
    static let attention = Color(red: 0x8c / 255.0, green: 0x8a / 255.0, blue: 0xfa / 255.0)
    static let failure = Color(red: 0xd9 / 255.0, green: 0x6c / 255.0, blue: 0x5f / 255.0)
}

private func rgb(_ hex: Int) -> Color {
    Color(
        red: Double((hex >> 16) & 0xff) / 255.0,
        green: Double((hex >> 8) & 0xff) / 255.0,
        blue: Double(hex & 0xff) / 255.0
    )
}

/// The app's status colors: accent is the only one that differs between its themes.
private func toneColor(_ tone: String, _ scheme: ColorScheme) -> Color {
    switch tone {
    case "success": return Tone.working
    case "warning": return Tone.unread
    case "danger": return Tone.failure
    case "accent": return scheme == .dark ? Tone.attention : rgb(0x6d6af8)
    default: return .secondary
    }
}

struct IslandMarkData {
    struct Layer {
        let path: String
        let evenOdd: Bool
        let color: Int?
    }

    let viewBox: CGRect
    let layers: [Layer]
}

/// A path of absolute M, L, C and Z commands, fitted into the view.
private struct MarkShape: Shape {
    let source: String
    let viewBox: CGRect

    func path(in rect: CGRect) -> Path {
        let scale = min(rect.width / viewBox.width, rect.height / viewBox.height)
        let left = rect.midX - viewBox.midX * scale
        let top = rect.midY - viewBox.midY * scale
        let words = source.split(whereSeparator: { $0 == " " || $0 == "," })
        var index = 0
        func point() -> CGPoint {
            guard index + 1 < words.count, let x = Double(words[index]), let y = Double(words[index + 1]) else {
                index = words.count
                return .zero
            }
            index += 2
            return CGPoint(x: left + x * scale, y: top + y * scale)
        }

        var path = Path()
        while index < words.count {
            let command = words[index]
            index += 1
            switch command {
            case "M": path.move(to: point())
            case "L": path.addLine(to: point())
            case "C":
                let first = point()
                let second = point()
                path.addCurve(to: point(), control1: first, control2: second)
            case "Z": path.closeSubpath()
            default: return path
            }
        }
        return path
    }
}

/// One of the app's own icons, in the current text color unless the icon brings its own.
struct IslandMark: View {
    let name: String
    var size: CGFloat = iconRoom

    var body: some View {
        if let mark = islandMarks[name] {
            ZStack {
                ForEach(Array(mark.layers.enumerated()), id: \.offset) { _, layer in
                    let shape = MarkShape(source: layer.path, viewBox: mark.viewBox)
                    if let color = layer.color {
                        shape.fill(rgb(color), style: FillStyle(eoFill: layer.evenOdd))
                    } else {
                        shape.fill(style: FillStyle(eoFill: layer.evenOdd))
                    }
                }
            }
            .frame(width: size, height: size)
        } else {
            // An agent without a mark of its own.
            Circle()
                .stroke(lineWidth: 1)
                .frame(width: size * 2 / 3, height: size * 2 / 3)
                .frame(width: size, height: size)
        }
    }
}

struct ProjectBadge: View {
    let name: String
    let hue: Int
    let personal: Bool
    var picture: String?

    var body: some View {
        if personal {
            IslandMark(name: "home")
        } else {
            face
                .frame(width: 16, height: 16)
                .clipShape(RoundedRectangle(cornerRadius: 3.5, style: .continuous))
                // Takes the room of the other icons, so the names line up.
                .frame(width: iconRoom, height: iconRoom)
        }
    }

    @ViewBuilder
    private var face: some View {
        if let picture, !picture.isEmpty, let image = NSImage(contentsOfFile: picture) {
            Image(nsImage: image)
                .resizable()
                .interpolation(.high)
                .scaledToFit()
        } else {
            ZStack {
                // hsl(hue 52% 78%), as `ProjectIcon.tsx` fills it.
                Color(hue: resolvedHue, saturation: 0.256, brightness: 0.894)
                Text(initial)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(rgb(0x26212a))
            }
        }
    }

    private var trimmed: String { name.trimmingCharacters(in: .whitespaces) }

    private var initial: String { trimmed.first.map { String($0).uppercased() } ?? "?" }

    private var resolvedHue: Double {
        if hue >= 0 { return Double(hue % 360) / 360.0 }
        var hash: UInt32 = 0
        for scalar in trimmed.unicodeScalars { hash = hash &* 31 &+ scalar.value }
        return Double(hash % 360) / 360.0
    }
}

struct QuestionStatusMark: View {
    let color: Color
    let countdown: QuestionCountdown?
    var dotSize: CGFloat = 8

    var body: some View {
        let now = countdown?.sampledAt ?? Date.now.timeIntervalSince1970 * 1000
        Group {
            if let countdown, countdown.at > now, countdown.at > countdown.from {
                ZStack {
                    Circle().strokeBorder(.secondary.opacity(0.35), lineWidth: 1)
                    Circle()
                        .trim(from: 0, to: min(1, (countdown.at - now) / (countdown.at - countdown.from)))
                        .stroke(color, lineWidth: 1)
                        .rotationEffect(.degrees(-90))
                        .frame(width: 9, height: 9)
                    Circle().fill(color).frame(width: 4, height: 4)
                }
            } else {
                dot
            }
        }
        .frame(width: 10, height: 10)
        .accessibilityHidden(true)
    }

    private var dot: some View {
        Circle().fill(color).frame(width: dotSize, height: dotSize)
    }
}

private struct StatusDot: View {
    let entry: ClowdyActivityAttributes.Entry
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let color = toneColor(entry.tone, scheme)
        if entry.tone == "accent" {
            QuestionStatusMark(color: color, countdown: entry.autoAnswer, dotSize: 6)
        } else if entry.ring {
            Circle().strokeBorder(color, lineWidth: 1).frame(width: 6, height: 6)
        } else {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
                // The app's dot of running work pulses. The system animates nothing here, so its halo stands still.
                .background {
                    if entry.live && entry.progress != nil {
                        Circle().fill(color.opacity(0.3)).frame(width: 10, height: 10)
                    }
                }
        }
    }
}

/// `WorkProgressPill.tsx`: the steps done, with the border filled as far.
private struct ProgressPill: View {
    let entry: ClowdyActivityAttributes.Entry
    let progress: ClowdyActivityAttributes.Entry.Progress

    var body: some View {
        let share = progress.total > 0 ? min(1, max(0, Double(progress.completed) / Double(progress.total))) : 0
        let done = Color.primary.opacity(0.4)
        let left = Color.primary.opacity(0.12)
        HStack(spacing: 4) {
            Text("\(progress.completed)/\(progress.total)")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(.secondary)
            StatusDot(entry: entry)
        }
        .padding(.horizontal, 6)
        .frame(height: 18)
        .background(Capsule().fill(Color.primary.opacity(0.06)))
        .overlay {
            Capsule().strokeBorder(
                AngularGradient(
                    stops: [
                        .init(color: done, location: 0),
                        .init(color: done, location: share),
                        .init(color: left, location: share),
                        .init(color: left, location: 1),
                    ],
                    center: .center,
                    startAngle: .degrees(-90),
                    endAngle: .degrees(270)
                ),
                lineWidth: 1
            )
        }
    }
}

private struct ActivityRow: View {
    let entry: ClowdyActivityAttributes.Entry

    private var mark: String {
        if entry.kind == "subagent" { return "subagent" }
        guard let engine = entry.engine, !engine.isEmpty else { return "chat" }
        return "provider:\(engine)"
    }

    var body: some View {
        HStack(spacing: 8) {
            IslandMark(name: mark)
            Text(entry.title)
                .font(.system(size: 13))
                .lineLimit(1)
            Spacer(minLength: 8)
            if let space = entry.space {
                Text(space)
                    .font(.system(size: 13))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .frame(maxWidth: 110, alignment: .trailing)
                    .fixedSize(horizontal: true, vertical: false)
            }
            if let progress = entry.progress {
                // The pill's round end reaches past the column of the plain dots, as in the app.
                ProgressPill(entry: entry, progress: progress).padding(.trailing, -6)
            } else {
                StatusDot(entry: entry)
                    .frame(width: 10)
                    .padding(.trailing, -2)
            }
        }
        .padding(.leading, 4 + CGFloat(min(max(entry.depth, 0), 4)) * 20)
        .padding(.trailing, 8)
        .frame(height: rowHeight)
        .contentShape(Rectangle())
    }
}

private struct GroupHeading: View {
    let group: ClowdyActivityAttributes.Group
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        HStack(spacing: 8) {
            if group.waiting {
                IslandMark(name: "attention").foregroundStyle(toneColor("accent", scheme))
            } else {
                ProjectBadge(
                    name: group.title,
                    hue: group.icon?.hue ?? -1,
                    personal: group.icon?.personal ?? false,
                    picture: group.iconPath
                )
            }
            Text(group.title)
                .font(.system(size: 13, weight: .medium))
                .lineLimit(1)
        }
        .padding(.horizontal, 4)
        .frame(height: headingHeight, alignment: .leading)
    }
}

func activityURL(
    scheme: String,
    projectId: String? = nil,
    chatId: String? = nil,
    source: String? = nil
) -> URL? {
    var components = URLComponents()
    components.scheme = scheme.isEmpty ? "clowdy" : scheme
    components.host = "activity"
    var queryItems: [URLQueryItem] = []
    if let source, !source.isEmpty {
        queryItems.append(URLQueryItem(name: "source", value: source))
    }
    if let projectId, !projectId.isEmpty, let chatId, !chatId.isEmpty {
        queryItems.append(URLQueryItem(name: "projectId", value: projectId))
        queryItems.append(URLQueryItem(name: "chatId", value: chatId))
    }
    if !queryItems.isEmpty {
        components.queryItems = queryItems
    }
    return components.url
}

struct ActivityList: View {
    let groups: [ClowdyActivityAttributes.Group]
    let headline: String
    let urlScheme: String

    var body: some View {
        if groups.isEmpty {
            Text(headline)
                .font(.system(size: 13))
                .foregroundStyle(.secondary)
                .frame(height: 24, alignment: .leading)
        } else {
            VStack(alignment: .leading, spacing: groupSpacing) {
                ForEach(Array(groups.enumerated()), id: \.offset) { index, group in
                    if index > 0 {
                        Rectangle().fill(Color.primary.opacity(0.1)).frame(height: 1)
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        GroupHeading(group: group)
                        ForEach(group.entries, id: \.id) { entry in
                            if let url = activityURL(
                                scheme: urlScheme,
                                projectId: entry.projectId,
                                chatId: entry.chatId,
                                source: "island"
                            ) {
                                Link(destination: url) { ActivityRow(entry: entry) }
                                    .buttonStyle(.plain)
                            } else {
                                ActivityRow(entry: entry)
                            }
                        }
                    }
                }
            }
        }
    }
}
