import ActivityKit
import SwiftUI
import WidgetKit

@main
struct ClowdyLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        ClowdyLiveActivityWidget()
        ClowdyAlertWidget()
    }
}

private enum Tone {
    static let brandAccent = Color(red: 0xd9 / 255.0, green: 0x73 / 255.0, blue: 0x48 / 255.0)
    static let working = Color(red: 0x5c / 255.0, green: 0x9b / 255.0, blue: 0x6c / 255.0)
    static let unread = Color(red: 0xd9 / 255.0, green: 0xa4 / 255.0, blue: 0x41 / 255.0)
    static let attention = Color(red: 0x8c / 255.0, green: 0x8a / 255.0, blue: 0xfa / 255.0)
    static let failure = Color(red: 0xe0 / 255.0, green: 0x6c / 255.0, blue: 0x55 / 255.0)
}

private func notificationTone(for kind: String) -> Color {
    switch kind {
    case "attention": return Tone.attention
    case "failure": return Tone.failure
    default: return Tone.unread
    }
}

private enum IndicatorKind: String, Hashable {
    case drafts
    case unread
    case attention
    case working

    var color: Color? {
        switch self {
        case .working: return Tone.working
        case .unread: return Tone.unread
        case .attention: return Tone.attention
        case .drafts: return nil
        }
    }

    var systemIcon: String? {
        self == .drafts ? "pencil" : nil
    }
}

private struct IndicatorItem: Hashable {
    let kind: IndicatorKind
    let count: Int
}

/// Picks up to 2 highest-priority nonzero indicators (`working > attention > unread`),
/// ordered left-to-right as `unread / attention / working` so green stays rightmost.
/// Drafts are excluded so unsent drafts do not surface on the island.
private func compactIndicators(for state: ClowdyActivityAttributes.ContentState) -> [IndicatorItem] {
    let candidates: [(IndicatorKind, Int, Int)] = [
        (.unread, state.unread, 0),
        (.attention, state.attention, 1),
        (.working, state.working, 2),
    ]
    var chosen = Set<IndicatorKind>()
    for kind in [IndicatorKind.working, .attention, .unread] {
        let count = candidates.first(where: { $0.0 == kind })?.1 ?? 0
        if count > 0 {
            chosen.insert(kind)
            if chosen.count == 2 { break }
        }
    }
    return candidates
        .filter { chosen.contains($0.0) }
        .sorted { $0.2 < $1.2 }
        .map { IndicatorItem(kind: $0.0, count: $0.1) }
}

/// Vector Clowdy mark (C + orange diamond) cropped to its glyph box from `assets/icon-light.svg`.
private struct ClowdyMark: View {
    var size: CGFloat = 13
    var cColor: Color = .primary

    private var aspectRatio: CGFloat { 532.48 / 552.96 }

    var body: some View {
        ZStack {
            CShape()
                .fill(cColor)
            DiamondShape()
                .fill(Tone.brandAccent)
        }
        .frame(width: size * aspectRatio, height: size)
    }
}

private func markPoint(_ x: CGFloat, _ y: CGFloat, in rect: CGRect) -> CGPoint {
    let boxX: CGFloat = 221.867
    let boxY: CGFloat = 235.52
    let boxW: CGFloat = 532.48
    let boxH: CGFloat = 552.96
    let s = min(rect.width / boxW, rect.height / boxH)
    let ox = rect.midX - (boxX + boxW / 2.0) * s
    let oy = rect.midY - (boxY + boxH / 2.0) * s
    return CGPoint(x: ox + x * s, y: oy + y * s)
}

private struct CShape: Shape {
    func path(in rect: CGRect) -> Path {
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            markPoint(x, y, in: rect)
        }

        var path = Path()
        path.move(to: pt(221.867, 512))
        path.addCurve(to: pt(293.473, 307.127), control1: pt(221.867, 430.238), control2: pt(242.344, 358.256))
        path.addCurve(to: pt(498.347, 235.52), control1: pt(344.602, 255.998), control2: pt(416.584, 235.52))
        path.addLine(to: pt(696.32, 235.52))
        path.addCurve(to: pt(754.347, 293.547), control1: pt(728.367, 235.52), control2: pt(754.347, 261.499))
        path.addCurve(to: pt(696.32, 351.573), control1: pt(754.347, 325.594), control2: pt(728.367, 351.573))
        path.addLine(to: pt(498.347, 351.573))
        path.addCurve(to: pt(375.54, 389.193), control1: pt(434.473, 351.573), control2: pt(397.229, 367.505))
        path.addCurve(to: pt(337.92, 512), control1: pt(353.851, 410.882), control2: pt(337.92, 448.127))
        path.addCurve(to: pt(375.54, 634.807), control1: pt(337.92, 575.873), control2: pt(353.851, 613.118))
        path.addCurve(to: pt(498.347, 672.427), control1: pt(397.229, 656.495), control2: pt(434.473, 672.427))
        path.addLine(to: pt(696.32, 672.427))
        path.addCurve(to: pt(754.347, 730.453), control1: pt(728.367, 672.427), control2: pt(754.347, 698.406))
        path.addCurve(to: pt(696.32, 788.48), control1: pt(754.347, 762.501), control2: pt(728.367, 788.48))
        path.addLine(to: pt(498.347, 788.48))
        path.addCurve(to: pt(293.473, 716.873), control1: pt(416.584, 788.48), control2: pt(344.602, 768.003))
        path.addCurve(to: pt(221.867, 512), control1: pt(242.344, 665.744), control2: pt(221.867, 593.762))
        path.closeSubpath()
        return path
    }
}

private struct DiamondShape: Shape {
    func path(in rect: CGRect) -> Path {
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            markPoint(x, y, in: rect)
        }

        var path = Path()
        path.move(to: pt(714.114, 483.037))
        path.addLine(to: pt(670.67, 439.592))
        path.addCurve(to: pt(612.743, 439.592), control1: pt(654.674, 423.596), control2: pt(628.739, 423.596))
        path.addLine(to: pt(569.299, 483.037))
        path.addCurve(to: pt(569.299, 540.963), control1: pt(553.303, 499.033), control2: pt(553.303, 524.967))
        path.addLine(to: pt(612.743, 584.408))
        path.addCurve(to: pt(670.67, 584.408), control1: pt(628.739, 600.404), control2: pt(654.674, 600.404))
        path.addLine(to: pt(714.114, 540.963))
        path.addCurve(to: pt(714.114, 483.037), control1: pt(730.11, 524.967), control2: pt(730.11, 499.033))
        path.closeSubpath()
        return path
    }
}

private struct CounterPill: View {
    let item: IndicatorItem
    var fontSize: CGFloat = 13

    var body: some View {
        HStack(spacing: 4) {
            if let systemIcon = item.kind.systemIcon {
                Image(systemName: systemIcon)
                    .font(.system(size: fontSize - 2, weight: .medium))
                    .foregroundStyle(.secondary)
            } else if let color = item.kind.color {
                Circle()
                    .fill(color)
                    .frame(width: 8, height: 8)
            }
            Text(item.count > 99 ? "99+" : "\(item.count)")
                .font(.system(size: fontSize, weight: .semibold))
                .monospacedDigit()
        }
    }
}

private struct EntryStatusDot: View {
    let status: String

    var body: some View {
        switch status {
        case "working":
            Circle().fill(Tone.working).frame(width: 8, height: 8)
        case "inside":
            Circle().stroke(Tone.working, lineWidth: 1.5).frame(width: 8, height: 8)
        case "unread":
            Circle().fill(Tone.unread).frame(width: 8, height: 8)
        case "attention":
            Circle().fill(Tone.attention).frame(width: 8, height: 8)
        default:
            Circle().fill(.clear).frame(width: 8, height: 8)
        }
    }
}

private struct EntryGroup: Identifiable {
    let project: String
    let projectHue: Int
    let projectPersonal: Bool
    let entries: [ClowdyActivityAttributes.Entry]
    var id: String { project }
}

private func groupedEntries(_ entries: [ClowdyActivityAttributes.Entry]) -> [EntryGroup] {
    var order: [String] = []
    var byProject: [String: [ClowdyActivityAttributes.Entry]] = [:]
    for entry in entries.prefix(4) {
        if byProject[entry.project] == nil {
            order.append(entry.project)
        }
        byProject[entry.project, default: []].append(entry)
    }
    return order.map { project in
        let groupEntries = byProject[project] ?? []
        let first = groupEntries.first
        return EntryGroup(
            project: project,
            projectHue: first?.projectHue ?? -1,
            projectPersonal: first?.projectPersonal ?? false,
            entries: groupEntries
        )
    }
}

private func fallbackProjectHue(for name: String) -> Double {
    var hash: UInt32 = 0
    for scalar in name.trimmingCharacters(in: .whitespaces).unicodeScalars {
        hash = hash &* 31 &+ scalar.value
    }
    return Double(hash % 360) / 360.0
}

private struct ProjectBadge: View {
    let name: String
    let hue: Int
    let personal: Bool

    var body: some View {
        if personal {
            Image(systemName: "house.fill")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)
                .frame(width: 14, height: 14)
        } else {
            let resolvedHue = hue >= 0 ? Double(hue % 360) / 360.0 : fallbackProjectHue(for: name)
            let initial = name.trimmingCharacters(in: .whitespaces).first.map { String($0).uppercased() } ?? "?"
            ZStack {
                RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                    .fill(Color(hue: resolvedHue, saturation: 0.45, brightness: 0.85))
                Text(initial)
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(Color(red: 0.12, green: 0.12, blue: 0.14))
            }
            .frame(width: 14, height: 14)
        }
    }
}

private struct AntigravityShape: Shape {
    func path(in rect: CGRect) -> Path {
        let s = min(rect.width / 16.0, rect.height / 16.0)
        let ox = rect.midX - 8.0 * s
        let oy = rect.midY - 8.0 * s
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: ox + x * s, y: oy + y * s)
        }
        var path = Path()
        path.move(to: pt(14.1452, 14.6818))
        path.addCurve(to: pt(15.0997, 13.7273), control1: pt(14.9937, 15.3182), control2: pt(16.2664, 14.894))
        path.addCurve(to: pt(7.99366, 1.0), control1: pt(11.5998, 10.3333), control2: pt(12.3421, 1.0))
        path.addCurve(to: pt(0.887603, 13.7273), control1: pt(3.64518, 1.0), control2: pt(4.3876, 10.3333))
        path.addCurve(to: pt(1.84215, 14.6818), control1: pt(-0.385123, 15.0), control2: pt(0.993664, 15.3182))
        path.addCurve(to: pt(7.99366, 8.5303), control1: pt(5.13002, 12.4545), control2: pt(4.9179, 8.5303))
        path.addCurve(to: pt(14.1452, 14.6818), control1: pt(11.0694, 8.5303), control2: pt(10.8573, 12.4545))
        path.closeSubpath()
        return path
    }
}

private struct CursorShape: Shape {
    func path(in rect: CGRect) -> Path {
        let box: CGFloat = 532.09
        let s = min(rect.width / box, rect.height / box)
        let ox = rect.midX - (-32.68 + box / 2.0) * s
        let oy = rect.midY - (box / 2.0) * s
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: ox + x * s, y: oy + y * s)
        }
        var path = Path()
        path.move(to: pt(457.43, 125.94))
        path.addLine(to: pt(244.42, 2.96))
        path.addCurve(to: pt(222.30, 2.96), control1: pt(237.58, -0.99), control2: pt(229.14, -0.99))
        path.addLine(to: pt(9.30, 125.94))
        path.addCurve(to: pt(0.0, 142.05), control1: pt(3.55, 129.26), control2: pt(0.0, 135.40))
        path.addLine(to: pt(0.0, 390.04))
        path.addCurve(to: pt(9.30, 406.15), control1: pt(0.0, 396.69), control2: pt(3.55, 402.83))
        path.addLine(to: pt(222.31, 529.13))
        path.addCurve(to: pt(244.43, 529.13), control1: pt(229.15, 533.08), control2: pt(237.59, 533.08))
        path.addLine(to: pt(457.44, 406.15))
        path.addCurve(to: pt(466.74, 390.04), control1: pt(463.19, 402.83), control2: pt(466.74, 396.69))
        path.addLine(to: pt(466.74, 142.05))
        path.addCurve(to: pt(457.43, 125.94), control1: pt(466.74, 135.40), control2: pt(463.19, 129.26))
        path.closeSubpath()
        path.move(to: pt(444.05, 151.99))
        path.addLine(to: pt(238.42, 508.15))
        path.addCurve(to: pt(233.36, 506.79), control1: pt(237.03, 510.55), control2: pt(233.36, 509.57))
        path.addLine(to: pt(233.36, 273.58))
        path.addCurve(to: pt(226.83, 262.27), control1: pt(233.36, 268.92), control2: pt(230.87, 264.61))
        path.addLine(to: pt(24.87, 145.67))
        path.addCurve(to: pt(26.23, 140.61), control1: pt(22.47, 144.28), control2: pt(23.45, 140.61))
        path.addLine(to: pt(437.49, 140.61))
        path.addCurve(to: pt(444.05, 151.99), control1: pt(443.33, 140.61), control2: pt(446.98, 146.94))
        path.closeSubpath()
        return path
    }
}

private struct ClaudeStarburstView: View {
    var body: some View {
        ZStack {
            ForEach(0..<6, id: \.self) { index in
                Capsule()
                    .fill(Color(red: 0xd9 / 255.0, green: 0x77 / 255.0, blue: 0x57 / 255.0))
                    .frame(width: 1.7, height: 13)
                    .rotationEffect(.degrees(Double(index) * 30.0))
            }
        }
        .frame(width: 14, height: 14)
    }
}

private struct AgentBadge: View {
    let kind: String
    let engine: String

    var body: some View {
        if kind == "subagent" {
            Image(systemName: "cpu")
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
                .frame(width: 14, height: 14)
        } else {
            switch engine {
            case "antigravity":
                AntigravityShape()
                    .fill(.primary)
                    .frame(width: 13, height: 13)
                    .frame(width: 14, height: 14)
            case "claude":
                ClaudeStarburstView()
            case "cursor":
                CursorShape()
                    .fill(.primary)
                    .frame(width: 13, height: 13)
                    .frame(width: 14, height: 14)
            case "codex", "openai":
                Image(systemName: "aqi.medium")
                    .font(.system(size: 12))
                    .foregroundStyle(.primary)
                    .frame(width: 14, height: 14)
            case "":
                Image(systemName: "bubble.left")
                    .font(.system(size: 11.5))
                    .foregroundStyle(.secondary)
                    .frame(width: 14, height: 14)
            default:
                Circle()
                    .stroke(.secondary, lineWidth: 1.4)
                    .frame(width: 11, height: 11)
                    .frame(width: 14, height: 14)
            }
        }
    }
}

private func activityURL(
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

private struct EntryRowContent: View {
    let entry: ClowdyActivityAttributes.Entry

    var body: some View {
        HStack(spacing: 8) {
            AgentBadge(kind: entry.kind, engine: entry.engine)
            Text(entry.title)
                .font(.system(size: 13))
                .lineLimit(1)
            Spacer(minLength: 12)
            EntryStatusDot(status: entry.status)
        }
        .padding(.leading, 4 + CGFloat(min(max(entry.depth, 0), 4)) * 16)
        .padding(.trailing, 4)
        .frame(height: 26)
        .contentShape(Rectangle())
    }
}

private struct GroupedEntriesList: View {
    let entries: [ClowdyActivityAttributes.Entry]
    let headline: String
    let urlScheme: String

    var body: some View {
        if entries.isEmpty {
            Text(headline)
                .font(.system(size: 12.5))
                .foregroundStyle(.secondary)
                .frame(height: 24, alignment: .leading)
        } else {
            let groups = groupedEntries(entries)
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
                    if index > 0 {
                        Divider()
                            .opacity(0.14)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        if !group.project.isEmpty {
                            HStack(spacing: 7) {
                                ProjectBadge(name: group.project, hue: group.projectHue, personal: group.projectPersonal)
                                Text(group.project)
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            .padding(.horizontal, 4)
                            .frame(height: 22, alignment: .leading)
                        }
                        ForEach(group.entries, id: \.id) { entry in
                            if let url = activityURL(
                                scheme: urlScheme,
                                projectId: entry.projectId,
                                chatId: entry.chatId,
                                source: "island"
                            ) {
                                Link(destination: url) {
                                    EntryRowContent(entry: entry)
                                }
                                .buttonStyle(.plain)
                            } else {
                                EntryRowContent(entry: entry)
                            }
                        }
                    }
                }
            }
        }
    }
}

private struct AlertNotificationBody: View {
    let alert: ClowdyAlertAttributes.ContentState
    let urlScheme: String

    @ViewBuilder
    private var row: some View {
        let tone = notificationTone(for: alert.kind)
        HStack(spacing: 11) {
            ZStack {
                Circle()
                    .fill(tone.opacity(0.22))
                    .frame(width: 26, height: 26)
                Circle()
                    .fill(tone)
                    .frame(width: 9, height: 9)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(alert.title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .lineLimit(1)
                if !alert.subtitle.isEmpty {
                    Text(alert.subtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)
        }
        .padding(.horizontal, 4)
        .padding(.vertical, 6)
        .contentShape(Rectangle())
    }

    var body: some View {
        if let url = activityURL(
            scheme: urlScheme,
            projectId: alert.projectId,
            chatId: alert.chatId,
            source: "alert"
        ) {
            Link(destination: url) {
                row
            }
            .buttonStyle(.plain)
        } else {
            row
        }
    }
}

private struct AlertLeadingIcon: View {
    let alert: ClowdyAlertAttributes.ContentState

    var body: some View {
        if !alert.projectName.isEmpty || alert.projectPersonal {
            ProjectBadge(name: alert.projectName, hue: alert.projectHue, personal: alert.projectPersonal)
        } else {
            ClowdyMark(size: 14, cColor: .white)
        }
    }
}

private struct AlertHeaderMeta: View {
    let alert: ClowdyAlertAttributes.ContentState

    var body: some View {
        if !alert.projectName.isEmpty {
            Text(alert.projectName)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
    }
}

private struct ExpandedEntriesView: View {
    let context: ActivityViewContext<ClowdyActivityAttributes>

    var body: some View {
        GroupedEntriesList(
            entries: context.state.entries,
            headline: context.state.headline,
            urlScheme: context.attributes.urlScheme
        )
        .frame(minWidth: 300, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .widgetURL(activityURL(scheme: context.attributes.urlScheme, source: "island"))
    }
}

private struct ExpandedAlertView: View {
    let context: ActivityViewContext<ClowdyAlertAttributes>

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                AlertLeadingIcon(alert: context.state)
                Spacer()
                AlertHeaderMeta(alert: context.state)
            }
            .padding(.horizontal, 2)

            AlertNotificationBody(alert: context.state, urlScheme: context.attributes.urlScheme)
        }
        .frame(minWidth: 320, alignment: .leading)
        .padding(.horizontal, 22)
        .padding(.vertical, 18)
        .widgetURL(
            activityURL(
                scheme: context.attributes.urlScheme,
                projectId: context.state.projectId,
                chatId: context.state.chatId,
                source: "alert"
            )
        )
    }
}

struct ClowdyLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ClowdyActivityAttributes.self) { context in
            ExpandedEntriesView(context: context)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.bottom) {
                    GroupedEntriesList(
                        entries: context.state.entries,
                        headline: context.state.headline,
                        urlScheme: context.attributes.urlScheme
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                ClowdyMark(size: 13, cColor: .white)
            } compactTrailing: {
                let items = compactIndicators(for: context.state)
                HStack(spacing: 7) {
                    // macOS 27.3 menu bar compatibility mode renders only compactTrailing, so include the mark here too.
                    ClowdyMark(size: 13, cColor: .white)
                    if items.isEmpty {
                        Text("0")
                            .font(.system(size: 13, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    } else {
                        HStack(spacing: 8) {
                            ForEach(items, id: \.kind) { item in
                                CounterPill(item: item)
                            }
                        }
                    }
                }
                .padding(.leading, 5)
            } minimal: {
                if context.state.working > 0 {
                    Circle().fill(Tone.working).frame(width: 8, height: 8)
                } else if context.state.attention > 0 {
                    Circle().fill(Tone.attention).frame(width: 8, height: 8)
                } else if context.state.unread > 0 {
                    Circle().fill(Tone.unread).frame(width: 8, height: 8)
                } else {
                    ClowdyMark(size: 12, cColor: .white)
                }
            }
            .keylineTint(Tone.brandAccent)
            .widgetURL(activityURL(scheme: context.attributes.urlScheme, source: "island"))
        }
    }
}

struct ClowdyAlertWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ClowdyAlertAttributes.self) { context in
            ExpandedAlertView(context: context)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    AlertLeadingIcon(alert: context.state)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    AlertHeaderMeta(alert: context.state)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    AlertNotificationBody(alert: context.state, urlScheme: context.attributes.urlScheme)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                ClowdyMark(size: 13, cColor: .white)
            } compactTrailing: {
                HStack(spacing: 7) {
                    ClowdyMark(size: 13, cColor: .white)
                    Circle()
                        .fill(notificationTone(for: context.state.kind))
                        .frame(width: 8, height: 8)
                }
                .padding(.leading, 5)
            } minimal: {
                Circle()
                    .fill(notificationTone(for: context.state.kind))
                    .frame(width: 8, height: 8)
            }
            .keylineTint(notificationTone(for: context.state.kind))
            .widgetURL(
                activityURL(
                    scheme: context.attributes.urlScheme,
                    projectId: context.state.projectId,
                    chatId: context.state.chatId,
                    source: "alert"
                )
            )
        }
    }
}
