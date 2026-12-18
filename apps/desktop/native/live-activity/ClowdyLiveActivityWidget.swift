import ActivityKit
import SwiftUI
import WidgetKit

@main
struct ClowdyLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        ClowdyLiveActivityWidget()
    }
}

private enum Tone {
    static let brandAccent = Color(red: 0xd9 / 255.0, green: 0x73 / 255.0, blue: 0x48 / 255.0)
    static let working = Color(red: 0x5c / 255.0, green: 0x9b / 255.0, blue: 0x6c / 255.0)
    static let unread = Color(red: 0xd9 / 255.0, green: 0xa4 / 255.0, blue: 0x41 / 255.0)
    static let attention = Color(red: 0x8c / 255.0, green: 0x8a / 255.0, blue: 0xfa / 255.0)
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

/// Picks up to 2 highest-priority nonzero indicators (`working > attention > unread > drafts`),
/// ordered left-to-right as `drafts / unread / attention / working` so green stays rightmost.
private func compactIndicators(for state: ClowdyActivityAttributes.ContentState) -> [IndicatorItem] {
    let candidates: [(IndicatorKind, Int, Int)] = [
        (.drafts, state.drafts, 0),
        (.unread, state.unread, 1),
        (.attention, state.attention, 2),
        (.working, state.working, 3),
    ]
    var chosen = Set<IndicatorKind>()
    for kind in [IndicatorKind.working, .attention, .unread, .drafts] {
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

private func allIndicators(for state: ClowdyActivityAttributes.ContentState) -> [IndicatorItem] {
    let candidates: [(IndicatorKind, Int)] = [
        (.drafts, state.drafts),
        (.unread, state.unread),
        (.attention, state.attention),
        (.working, state.working),
    ]
    return candidates.compactMap { $0.1 > 0 ? IndicatorItem(kind: $0.0, count: $0.1) : nil }
}

/// Vector Clowdy mark (C + rotated rounded square) matching `assets/icon-light.svg`.
private struct ClowdyMark: View {
    var size: CGFloat = 13
    var cColor: Color = .primary

    var body: some View {
        ZStack {
            CShape()
                .fill(cColor)
            RoundedRectangle(cornerRadius: size * 0.12, style: .continuous)
                .fill(Tone.brandAccent)
                .frame(width: size * 0.28, height: size * 0.28)
                .rotationEffect(.degrees(45))
                .offset(x: size * 0.14)
        }
        .frame(width: size, height: size)
    }
}

private struct CShape: Shape {
    func path(in rect: CGRect) -> Path {
        let s = min(rect.width, rect.height) / 1024.0
        let ox = rect.midX - 512.0 * s
        let oy = rect.midY - 512.0 * s
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: ox + x * s, y: oy + y * s)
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

private struct CounterPill: View {
    let item: IndicatorItem

    var body: some View {
        HStack(spacing: 3) {
            if let systemIcon = item.kind.systemIcon {
                Image(systemName: systemIcon)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.secondary)
            } else if let color = item.kind.color {
                Circle()
                    .fill(color)
                    .frame(width: 7, height: 7)
            }
            Text(item.count > 99 ? "99+" : "\(item.count)")
                .font(.system(size: 11, weight: .semibold, design: .rounded))
                .monospacedDigit()
        }
    }
}

private struct AllCountersView: View {
    let state: ClowdyActivityAttributes.ContentState

    var body: some View {
        let items = allIndicators(for: state)
        HStack(spacing: 6) {
            if items.isEmpty {
                Text("Idle")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)
            } else {
                ForEach(items, id: \.kind) { item in
                    CounterPill(item: item)
                }
            }
        }
    }
}

private struct EntryStatusDot: View {
    let status: String

    var body: some View {
        switch status {
        case "working":
            Circle().fill(Tone.working).frame(width: 7, height: 7)
        case "inside":
            Circle().stroke(Tone.working, lineWidth: 1.5).frame(width: 7, height: 7)
        case "unread":
            Circle().fill(Tone.unread).frame(width: 7, height: 7)
        case "attention":
            Circle().fill(Tone.attention).frame(width: 7, height: 7)
        default:
            Circle().fill(.clear).frame(width: 7, height: 7)
        }
    }
}

private struct ExpandedEntriesView: View {
    let context: ActivityViewContext<ClowdyActivityAttributes>

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                ClowdyMark(size: 14)
                Text(context.attributes.spaceName)
                    .font(.system(size: 13, weight: .semibold))
                Spacer()
                AllCountersView(state: context.state)
            }

            if context.state.entries.isEmpty {
                Text(context.state.headline)
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
            } else {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(context.state.entries.prefix(4), id: \.id) { entry in
                        HStack(spacing: 6) {
                            EntryStatusDot(status: entry.status)
                            Text(entry.title)
                                .font(.system(size: 12))
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            if !entry.project.isEmpty {
                                Text(entry.project)
                                    .font(.system(size: 10))
                                    .foregroundStyle(.tertiary)
                                    .lineLimit(1)
                            }
                            if entry.draft {
                                Image(systemName: "pencil")
                                    .font(.system(size: 10))
                                    .foregroundStyle(.secondary)
                            }
                            if let label = statusLabel(entry.status) {
                                Text(label)
                                    .font(.system(size: 10))
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
        }
        .padding(12)
    }

    private func statusLabel(_ status: String) -> String? {
        switch status {
        case "working": return "Working"
        case "inside": return "Agents inside"
        case "unread": return "Unread"
        case "attention": return "Waiting"
        default: return nil
        }
    }
}

struct ClowdyLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ClowdyActivityAttributes.self) { context in
            ExpandedEntriesView(context: context)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        ClowdyMark(size: 14, cColor: .white)
                        Text(context.attributes.spaceName)
                            .font(.system(size: 12, weight: .semibold))
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    AllCountersView(state: context.state)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 4) {
                        if context.state.entries.isEmpty {
                            Text(context.state.headline)
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(context.state.entries.prefix(4), id: \.id) { entry in
                                HStack(spacing: 6) {
                                    EntryStatusDot(status: entry.status)
                                    Text(entry.title)
                                        .font(.system(size: 11))
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if entry.draft {
                                        Image(systemName: "pencil")
                                            .font(.system(size: 9))
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                ClowdyMark(size: 13, cColor: .white)
            } compactTrailing: {
                let items = compactIndicators(for: context.state)
                if items.isEmpty {
                    Text("0")
                        .font(.system(size: 11, weight: .medium, design: .rounded))
                        .foregroundStyle(.secondary)
                } else {
                    HStack(spacing: 5) {
                        ForEach(items, id: \.kind) { item in
                            CounterPill(item: item)
                        }
                    }
                }
            } minimal: {
                if context.state.working > 0 {
                    Circle().fill(Tone.working).frame(width: 8, height: 8)
                } else if context.state.attention > 0 {
                    Circle().fill(Tone.attention).frame(width: 8, height: 8)
                } else if context.state.unread > 0 {
                    Circle().fill(Tone.unread).frame(width: 8, height: 8)
                } else if context.state.drafts > 0 {
                    Image(systemName: "pencil")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(.secondary)
                } else {
                    ClowdyMark(size: 12, cColor: .white)
                }
            }
            .keylineTint(Tone.brandAccent)
        }
    }
}
