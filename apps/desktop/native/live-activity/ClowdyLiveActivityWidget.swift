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
    let countdown: QuestionCountdown?
    var fontSize: CGFloat = 13

    var body: some View {
        HStack(spacing: 4) {
            if let systemIcon = item.kind.systemIcon {
                Image(systemName: systemIcon)
                    .font(.system(size: fontSize - 2, weight: .medium))
                    .foregroundStyle(.secondary)
            } else if item.kind == .attention {
                QuestionStatusMark(color: Tone.attention, countdown: countdown)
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
                QuestionStatusMark(color: tone, countdown: alert.autoAnswer, dotSize: 9)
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
            ProjectBadge(
                name: alert.projectName,
                hue: alert.projectHue,
                personal: alert.projectPersonal,
                picture: alert.projectIconPath
            )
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
        ActivityList(
            groups: context.state.groups,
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
                    ActivityList(
                        groups: context.state.groups,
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
                                CounterPill(item: item, countdown: context.state.autoAnswer)
                            }
                        }
                    }
                }
                .padding(.leading, 5)
            } minimal: {
                if context.state.working > 0 {
                    Circle().fill(Tone.working).frame(width: 8, height: 8)
                } else if context.state.attention > 0 {
                    QuestionStatusMark(color: Tone.attention, countdown: context.state.autoAnswer)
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
                    QuestionStatusMark(color: notificationTone(for: context.state.kind), countdown: context.state.autoAnswer)
                }
                .padding(.leading, 5)
            } minimal: {
                QuestionStatusMark(color: notificationTone(for: context.state.kind), countdown: context.state.autoAnswer)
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
