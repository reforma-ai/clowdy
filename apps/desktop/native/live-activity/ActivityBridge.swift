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
    private var transientEndTask: Task<Void, Never>?
    private var alertTask: Task<Void, Never>?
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
        transientEndTask?.cancel()
        transientEndTask = nil
        desiredState = state
        scheduleSync()
    }

    private func scheduleTransientEndIfIdle() {
        transientEndTask?.cancel()
        transientEndTask = nil
        guard desiredState == nil else { return }
        transientEndTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 5_500_000_000)
            guard !Task.isCancelled, let self, self.desiredState == nil else { return }
            await self.endAllActivities()
        }
    }

    func triggerAlert(state: ClowdyActivityAttributes.ContentState, title: String, body: String) {
        transientEndTask?.cancel()
        transientEndTask = nil
        alertTask?.cancel()
        let alert = AlertConfiguration(
            title: LocalizedStringResource(stringLiteral: title),
            body: LocalizedStringResource(stringLiteral: body),
            sound: .default
        )
        alertTask = Task { @MainActor [weak self] in
            guard let self else { return }
            if let pendingSync = self.syncTask {
                await pendingSync.value
            }
            guard !Task.isCancelled else { return }
            if let current = self.activity, current.activityState == .active {
                await current.update(.init(state: state, staleDate: nil), alertConfiguration: alert)
                self.scheduleTransientEndIfIdle()
                return
            }
            if let existing = Activity<ClowdyActivityAttributes>.activities.first(where: { $0.activityState == .active }) {
                self.activity = existing
                await existing.update(.init(state: state, staleDate: nil), alertConfiguration: alert)
                self.scheduleTransientEndIfIdle()
                return
            }
            let attributes = currentAttributes()
            do {
                let created = try Activity.request(
                    attributes: attributes,
                    content: .init(state: state, staleDate: nil),
                    pushType: nil
                )
                self.activity = created
                await created.update(.init(state: state, staleDate: nil), alertConfiguration: alert)
                self.scheduleTransientEndIfIdle()
            } catch {
                NSLog("Clowdy Activity alert failed: %@", String(describing: error))
            }
        }
    }

    func endSynchronously(timeoutSeconds: TimeInterval) {
        generation &+= 1
        transientEndTask?.cancel()
        transientEndTask = nil
        let pendingAlert = alertTask
        alertTask?.cancel()
        alertTask = nil
        desiredState = nil
        needsSync = true
        let pendingSync = syncTask
        syncTask = nil
        let sem = DispatchSemaphore(value: 0)
        Task { @MainActor in
            if let pendingAlert {
                await pendingAlert.value
            }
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
            while self.needsSync {
                self.needsSync = false
                await self.syncOnce()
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
        guard let target = desiredState else {
            await endAllActivities()
            return
        }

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
            await activeExisting.update(.init(state: latest, staleDate: nil))
            return
        }

        for stale in Activity<ClowdyActivityAttributes>.activities {
            await stale.end(nil, dismissalPolicy: .immediate)
        }

        guard generation == startGeneration, let latest = desiredState else {
            if desiredState == nil {
                await endAllActivities()
            }
            return
        }

        let attributes = currentAttributes()
        do {
            let created = try Activity.request(
                attributes: attributes,
                content: .init(state: latest, staleDate: nil),
                pushType: nil
            )
            if desiredState == nil {
                await created.end(nil, dismissalPolicy: .immediate)
                return
            }
            activity = created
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
    titlePtr: UnsafePointer<CChar>?,
    bodyPtr: UnsafePointer<CChar>?,
    working: Int32,
    unread: Int32,
    attention: Int32,
    drafts: Int32,
    headlinePtr: UnsafePointer<CChar>?,
    entriesJsonPtr: UnsafePointer<CChar>?
) -> Bool {
    guard #available(macOS 27.3, *), clowdyLiveActivityAvailable() else { return false }
    let title = titlePtr.map { String(cString: $0) } ?? "Clowdy"
    let body = bodyPtr.map { String(cString: $0) } ?? ""
    let headline = headlinePtr.map { String(cString: $0) } ?? "No activity"
    let entriesJson = entriesJsonPtr.map { String(cString: $0) }
    let state = ClowdyActivityAttributes.ContentState(
        working: max(0, Int(working)),
        unread: max(0, Int(unread)),
        attention: max(0, Int(attention)),
        drafts: max(0, Int(drafts)),
        headline: headline,
        entries: Array(parseEntries(from: entriesJson).prefix(4))
    )
    if Thread.isMainThread {
        MainActor.assumeIsolated {
            ClowdyLiveActivityCoordinator.shared.triggerAlert(state: state, title: title, body: body)
        }
    } else {
        DispatchQueue.main.async {
            ClowdyLiveActivityCoordinator.shared.triggerAlert(state: state, title: title, body: body)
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
            ClowdyLiveActivityCoordinator.shared.setDesiredState(nil)
        }
    } else {
        DispatchQueue.main.async {
            ClowdyLiveActivityCoordinator.shared.setDesiredState(nil)
        }
    }
}
