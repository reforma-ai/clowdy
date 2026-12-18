import ActivityKit
import AppKit
import Foundation

@available(macOS 27.3, *)
@MainActor
private final class ClowdyLiveActivityCoordinator {
    static let shared = ClowdyLiveActivityCoordinator()

    private var activity: Activity<ClowdyActivityAttributes>?
    private var desiredState: ClowdyActivityAttributes.ContentState?
    private var syncTask: Task<Void, Never>?
    private var needsSync = false
    private var generation: UInt64 = 0
    private var didRegisterObserver = false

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
                guard let self, self.desiredState != nil, self.activity == nil else { return }
                self.scheduleSync()
            }
        }
    }

    func setDesiredState(_ state: ClowdyActivityAttributes.ContentState?) {
        generation &+= 1
        desiredState = state
        scheduleSync()
    }

    func endSynchronously(timeoutSeconds: TimeInterval) {
        generation &+= 1
        desiredState = nil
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

        let attributes = ClowdyActivityAttributes(spaceName: "Clowdy")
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
