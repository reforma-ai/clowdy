import ActivityKit
import AppKit
import Foundation

private func currentAttributes() -> ClowdyActivityAttributes {
    let scheme = Bundle.main.bundleIdentifier == "app.clowdy.desktop.dev" ? "clowdy-dev" : "clowdy"
    return ClowdyActivityAttributes(spaceName: "Clowdy", urlScheme: scheme)
}

@available(macOS 27.3, *)
@MainActor
private final class ClowdyLiveActivityCoordinator {
    static let shared = ClowdyLiveActivityCoordinator()

    private var activity: Activity<ClowdyActivityAttributes>?
    private var desiredState: ClowdyActivityAttributes.ContentState?
    private var activeAlert: ClowdyActivityAttributes.AlertBanner?
    private var alertClearTask: Task<Void, Never>?
    private var pendingAlert: (state: ClowdyActivityAttributes.ContentState, alert: AlertConfiguration)?
    private var syncTask: Task<Void, Never>?
    private var needsSync = false
    private var generation: UInt64 = 0
    private var didRegisterObserver = false
    private var availabilityTask: Task<Void, Never>?
    private var lastAvailability: Bool?
    private var onAvailabilityChange: ((Bool) -> Void)?

    private init() {
        ensureActiveObserver()
    }

    private func ensureActiveObserver() {
        guard !didRegisterObserver else { return }
        didRegisterObserver = true
        NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.notifyAvailabilityIfChanged()
                if self.desiredState != nil, self.activity == nil {
                    self.scheduleSync()
                }
            }
        }
    }

    func setAvailabilityListener(_ listener: ((Bool) -> Void)?) {
        onAvailabilityChange = listener
        availabilityTask?.cancel()
        availabilityTask = nil
        guard listener != nil else { return }
        lastAvailability = clowdyLiveActivityAvailable()
        availabilityTask = Task { @MainActor [weak self] in
            for await _ in ActivityAuthorizationInfo().activityEnablementUpdates {
                if Task.isCancelled { break }
                self?.notifyAvailabilityIfChanged()
            }
        }
    }

    private func notifyAvailabilityIfChanged() {
        guard let onAvailabilityChange else { return }
        let current = clowdyLiveActivityAvailable()
        if current != lastAvailability {
            lastAvailability = current
            onAvailabilityChange(current)
        }
    }

    func setDesiredState(_ state: ClowdyActivityAttributes.ContentState?) {
        generation &+= 1
        desiredState = state
        scheduleSync()
    }

    private func withActiveAlert(_ base: ClowdyActivityAttributes.ContentState) -> ClowdyActivityAttributes.ContentState {
        var copy = base
        copy.alert = activeAlert
        return copy
    }

    private func scheduleAlertClear() {
        alertClearTask?.cancel()
        alertClearTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_200_000_000)
            guard !Task.isCancelled, let self else { return }
            self.activeAlert = nil
            self.alertClearTask = nil
            self.scheduleSync()
        }
    }

    private func watchActivityState(_ created: Activity<ClowdyActivityAttributes>) {
        Task { @MainActor [weak self] in
            for await stateUpdate in created.activityStateUpdates {
                if stateUpdate == .ended || stateUpdate == .dismissed {
                    if self?.activity?.id == created.id {
                        self?.activity = nil
                    }
                    break
                }
            }
        }
    }

    func triggerAlert(baseState: ClowdyActivityAttributes.ContentState, banner: ClowdyActivityAttributes.AlertBanner) {
        generation &+= 1
        activeAlert = banner
        alertClearTask?.cancel()
        alertClearTask = nil
        var state = baseState
        state.alert = banner
        let alertBody = banner.projectName.isEmpty ? banner.subtitle : "\(banner.projectName) - \(banner.subtitle)"
        let alert = AlertConfiguration(
            title: LocalizedStringResource(stringLiteral: banner.title),
            body: LocalizedStringResource(stringLiteral: alertBody),
            sound: .default
        )
        pendingAlert = (state: state, alert: alert)
        scheduleSync()
    }

    private func performAlert(state: ClowdyActivityAttributes.ContentState, alert: AlertConfiguration) async {
        if let current = activity, current.activityState == .active {
            await current.update(.init(state: state, staleDate: nil), alertConfiguration: alert)
            scheduleAlertClear()
            return
        }
        if let existing = Activity<ClowdyActivityAttributes>.activities.first(where: { $0.activityState == .active }) {
            for extra in Activity<ClowdyActivityAttributes>.activities where extra.id != existing.id {
                await extra.end(nil, dismissalPolicy: .immediate)
            }
            activity = existing
            watchActivityState(existing)
            await existing.update(.init(state: state, staleDate: nil), alertConfiguration: alert)
            scheduleAlertClear()
            return
        }
        let attributes = currentAttributes()
        do {
            let created = try Activity.request(
                attributes: attributes,
                content: .init(state: state, staleDate: nil),
                pushType: nil
            )
            activity = created
            watchActivityState(created)
            await created.update(.init(state: state, staleDate: nil), alertConfiguration: alert)
            scheduleAlertClear()
        } catch {
            if pendingAlert == nil {
                activeAlert = nil
            }
            NSLog("Clowdy Activity alert failed: %@", String(describing: error))
        }
    }

    private func resetToIdleState() {
        generation &+= 1
        alertClearTask?.cancel()
        alertClearTask = nil
        activeAlert = nil
        pendingAlert = nil
        desiredState = nil
    }

    func endImmediately() {
        resetToIdleState()
        scheduleSync()
    }

    func endSynchronously(timeoutSeconds: TimeInterval) {
        resetToIdleState()
        needsSync = true
        let pendingSync = syncTask
        syncTask = nil
        let sem = DispatchSemaphore(value: 0)
        Task { @MainActor in
            if let pendingSync {
                await pendingSync.value
            }
            await self.endAllActivities()
            sem.signal()
        }
        if Thread.isMainThread {
            let deadline = Date().addingTimeInterval(timeoutSeconds)
            while sem.wait(timeout: .now()) == .timedOut, Date() < deadline {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
        } else {
            _ = sem.wait(timeout: .now() + timeoutSeconds)
        }
    }

    private func scheduleSync() {
        needsSync = true
        guard syncTask == nil else { return }
        syncTask = Task { @MainActor [weak self] in
            guard let self else { return }
            while self.needsSync || self.pendingAlert != nil {
                if let queuedAlert = self.pendingAlert {
                    self.pendingAlert = nil
                    await self.performAlert(state: queuedAlert.state, alert: queuedAlert.alert)
                }
                if self.needsSync {
                    self.needsSync = false
                    await self.syncOnce()
                }
            }
            self.syncTask = nil
        }
    }

    private func endAllActivities() async {
        let active = activity
        activity = nil
        if let active {
            await active.end(nil, dismissalPolicy: .immediate)
        }
        for stale in Activity<ClowdyActivityAttributes>.activities {
            await stale.end(nil, dismissalPolicy: .immediate)
        }
    }

    private func syncOnce() async {
        let startGeneration = generation
        guard let baseTarget = desiredState else {
            if activeAlert == nil {
                await endAllActivities()
            }
            return
        }
        let target = withActiveAlert(baseTarget)

        if let current = activity, current.activityState == .active {
            await current.update(.init(state: target, staleDate: nil))
            return
        }

        if let activeExisting = Activity<ClowdyActivityAttributes>.activities.first(where: { $0.activityState == .active }) {
            for extra in Activity<ClowdyActivityAttributes>.activities where extra.id != activeExisting.id {
                await extra.end(nil, dismissalPolicy: .immediate)
            }
            guard generation == startGeneration, let latest = desiredState else { return }
            activity = activeExisting
            watchActivityState(activeExisting)
            await activeExisting.update(.init(state: withActiveAlert(latest), staleDate: nil))
            return
        }

        for stale in Activity<ClowdyActivityAttributes>.activities {
            await stale.end(nil, dismissalPolicy: .immediate)
        }

        guard generation == startGeneration, let latest = desiredState else {
            if desiredState == nil && activeAlert == nil {
                await endAllActivities()
            }
            return
        }

        let attributes = currentAttributes()
        do {
            let created = try Activity.request(
                attributes: attributes,
                content: .init(state: withActiveAlert(latest), staleDate: nil),
                pushType: nil
            )
            if desiredState == nil && activeAlert == nil {
                await created.end(nil, dismissalPolicy: .immediate)
                return
            }
            activity = created
            watchActivityState(created)
        } catch {
            // Live Activities may fail with `unsupportedTarget` before activation; didBecomeActive retries when active.
            NSLog("Clowdy Activity.request deferred/failed: %@", String(describing: error))
        }
    }
}

private func parseEntries(from jsonString: String?) -> [ClowdyActivityAttributes.Entry] {
    guard let jsonString, let data = jsonString.data(using: .utf8) else { return [] }
    return (try? JSONDecoder().decode([ClowdyActivityAttributes.Entry].self, from: data)) ?? []
}

public typealias ClowdyAvailabilityCallback = @convention(c) (Bool, UnsafeMutableRawPointer?) -> Void

@_cdecl("clowdy_live_activity_available")
public func clowdyLiveActivityAvailable() -> Bool {
    guard #available(macOS 27.3, *) else { return false }
    guard (Bundle.main.object(forInfoDictionaryKey: "NSSupportsLiveActivities") as? Bool) == true else {
        return false
    }
    guard let plugInsURL = Bundle.main.builtInPlugInsURL else { return false }
    let appexURL = plugInsURL.appendingPathComponent("ClowdyLiveActivity.appex")
    guard FileManager.default.fileExists(atPath: appexURL.path) else { return false }
    return ActivityAuthorizationInfo().areActivitiesEnabled
}

@_cdecl("clowdy_live_activity_watch_availability")
public func clowdyLiveActivityWatchAvailability(
    callback: ClowdyAvailabilityCallback?,
    context: UnsafeMutableRawPointer?
) {
    guard #available(macOS 27.3, *) else { return }
    let apply: @MainActor () -> Void = {
        if let callback {
            ClowdyLiveActivityCoordinator.shared.setAvailabilityListener { available in
                callback(available, context)
            }
        } else {
            ClowdyLiveActivityCoordinator.shared.setAvailabilityListener(nil)
        }
    }
    if Thread.isMainThread {
        MainActor.assumeIsolated(apply)
    } else {
        DispatchQueue.main.async {
            MainActor.assumeIsolated(apply)
        }
    }
}

@_cdecl("clowdy_live_activity_update")
public func clowdyLiveActivityUpdate(
    visible: Bool,
    working: Int32,
    unread: Int32,
    attention: Int32,
    drafts: Int32,
    headlinePtr: UnsafePointer<CChar>?,
    entriesJsonPtr: UnsafePointer<CChar>?
) {
    guard #available(macOS 27.3, *) else { return }
    let headline = headlinePtr.map { String(cString: $0) } ?? "No activity"
    let entriesJson = entriesJsonPtr.map { String(cString: $0) }
    let state = visible
        ? ClowdyActivityAttributes.ContentState(
            working: max(0, Int(working)),
            unread: max(0, Int(unread)),
            attention: max(0, Int(attention)),
            drafts: max(0, Int(drafts)),
            headline: headline,
            entries: Array(parseEntries(from: entriesJson).prefix(4))
        )
        : nil
    if Thread.isMainThread {
        MainActor.assumeIsolated {
            ClowdyLiveActivityCoordinator.shared.setDesiredState(state)
        }
    } else {
        DispatchQueue.main.async {
            ClowdyLiveActivityCoordinator.shared.setDesiredState(state)
        }
    }
}

@_cdecl("clowdy_live_activity_notify")
public func clowdyLiveActivityNotify(
    kindPtr: UnsafePointer<CChar>?,
    titlePtr: UnsafePointer<CChar>?,
    bodyPtr: UnsafePointer<CChar>?,
    projectNamePtr: UnsafePointer<CChar>?,
    projectIdPtr: UnsafePointer<CChar>?,
    chatIdPtr: UnsafePointer<CChar>?,
    working: Int32,
    unread: Int32,
    attention: Int32,
    drafts: Int32,
    headlinePtr: UnsafePointer<CChar>?,
    entriesJsonPtr: UnsafePointer<CChar>?
) -> Bool {
    guard #available(macOS 27.3, *), clowdyLiveActivityAvailable() else { return false }
    let kind = kindPtr.map { String(cString: $0) } ?? "completion"
    let title = titlePtr.map { String(cString: $0) } ?? "Clowdy"
    let subtitle = bodyPtr.map { String(cString: $0) } ?? ""
    let projectName = projectNamePtr.map { String(cString: $0) } ?? ""
    let projectId = projectIdPtr.map { String(cString: $0) } ?? ""
    let chatId = chatIdPtr.map { String(cString: $0) } ?? ""
    let headline = headlinePtr.map { String(cString: $0) } ?? "No activity"
    let entriesJson = entriesJsonPtr.map { String(cString: $0) }
    let banner = ClowdyActivityAttributes.AlertBanner(
        kind: kind,
        title: title,
        subtitle: subtitle,
        projectName: projectName,
        projectId: projectId,
        chatId: chatId
    )
    let state = ClowdyActivityAttributes.ContentState(
        working: max(0, Int(working)),
        unread: max(0, Int(unread)),
        attention: max(0, Int(attention)),
        drafts: max(0, Int(drafts)),
        headline: headline,
        entries: Array(parseEntries(from: entriesJson).prefix(4)),
        alert: banner
    )
    if Thread.isMainThread {
        MainActor.assumeIsolated {
            ClowdyLiveActivityCoordinator.shared.triggerAlert(baseState: state, banner: banner)
        }
    } else {
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                ClowdyLiveActivityCoordinator.shared.triggerAlert(baseState: state, banner: banner)
            }
        }
    }
    return true
}

@_cdecl("clowdy_live_activity_end")
public func clowdyLiveActivityEnd(blocking: Bool) {
    guard #available(macOS 27.3, *) else { return }
    if blocking {
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                ClowdyLiveActivityCoordinator.shared.endSynchronously(timeoutSeconds: 0.4)
            }
        } else {
            DispatchQueue.main.sync {
                ClowdyLiveActivityCoordinator.shared.endSynchronously(timeoutSeconds: 0.4)
            }
        }
        return
    }
    if Thread.isMainThread {
        MainActor.assumeIsolated {
            ClowdyLiveActivityCoordinator.shared.endImmediately()
        }
    } else {
        DispatchQueue.main.async {
            ClowdyLiveActivityCoordinator.shared.endImmediately()
        }
    }
}
