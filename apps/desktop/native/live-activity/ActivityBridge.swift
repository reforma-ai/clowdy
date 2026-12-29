import ActivityKit
import AppKit
import Foundation

private func currentUrlScheme() -> String {
    Bundle.main.bundleIdentifier == "app.clowdy.desktop.dev" ? "clowdy-dev" : "clowdy"
}

private func currentAttributes() -> ClowdyActivityAttributes {
    ClowdyActivityAttributes(spaceName: "Clowdy", urlScheme: currentUrlScheme())
}

private func currentAlertAttributes() -> ClowdyAlertAttributes {
    ClowdyAlertAttributes(urlScheme: currentUrlScheme())
}

@available(macOS 27.3, *)
@MainActor
private final class ClowdyLiveActivityCoordinator {
    static let shared = ClowdyLiveActivityCoordinator()

    private var activity: Activity<ClowdyActivityAttributes>?
    private var alertActivity: Activity<ClowdyAlertAttributes>?
    private var desiredState: ClowdyActivityAttributes.ContentState?
    private var alertEndTask: Task<Void, Never>?
    private var pendingAlert: (state: ClowdyAlertAttributes.ContentState, alert: AlertConfiguration)?
    private var alertCountdown: QuestionCountdown?
    private var countdownTask: Task<Void, Never>?
    private var syncTask: Task<Void, Never>?
    private var syncTaskToken: UInt64 = 0
    private var needsSync = false
    private var needsAlertEnd = false
    private var needsMainCollapse = false
    private var generation: UInt64 = 0
    private var alertGeneration: UInt64 = 0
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

    func setDesiredState(
        _ state: ClowdyActivityAttributes.ContentState?,
        refreshAlertCountdown: Bool,
        nextAlertCountdown: QuestionCountdown?
    ) {
        generation &+= 1
        desiredState = state
        if refreshAlertCountdown {
            alertCountdown = nextAlertCountdown
        }
        sampleCountdowns()
        scheduleSync()
    }

    private func scheduleAlertEnd() {
        alertEndTask?.cancel()
        sampleCountdowns()
        alertEndTask = Task { @MainActor [weak self] in
            // Fallback end well after the system alert collapses cleanly so transient pills never linger.
            try? await Task.sleep(nanoseconds: 7_500_000_000)
            guard !Task.isCancelled, let self else { return }
            self.alertEndTask = nil
            self.needsAlertEnd = true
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

    private func watchAlertState(_ created: Activity<ClowdyAlertAttributes>) {
        Task { @MainActor [weak self] in
            for await stateUpdate in created.activityStateUpdates {
                if stateUpdate == .ended || stateUpdate == .dismissed {
                    if self?.alertActivity?.id == created.id {
                        self?.alertActivity = nil
                    }
                    break
                }
            }
        }
    }

    func triggerAlert(state: ClowdyAlertAttributes.ContentState) {
        alertGeneration &+= 1
        alertCountdown = state.autoAnswer
        needsAlertEnd = false
        alertEndTask?.cancel()
        alertEndTask = nil
        let alertBody = state.projectName.isEmpty ? state.subtitle : "\(state.projectName) - \(state.subtitle)"
        let alert = AlertConfiguration(
            title: LocalizedStringResource(stringLiteral: state.title),
            body: LocalizedStringResource(stringLiteral: alertBody),
            sound: .default
        )
        pendingAlert = (state: state, alert: alert)
        sampleCountdowns()
        scheduleSync()
    }

    /// The widget process renders snapshots. At ten points wide the ring needs about one sample per point of its circumference.
    private func sampleCountdowns() {
        countdownTask?.cancel()
        countdownTask = nil
        let now = Date.now.timeIntervalSince1970 * 1000
        var nextIn: Double = .infinity

        func sample(_ countdown: QuestionCountdown?) -> QuestionCountdown? {
            guard var countdown, countdown.at > now else { return nil }
            countdown.sampledAt = now
            let interval = max(1_000, (countdown.at - countdown.from) / 30)
            nextIn = min(nextIn, interval, countdown.at - now)
            return countdown
        }

        if var state = desiredState {
            state.autoAnswer = sample(state.autoAnswer)
            for group in state.groups.indices {
                for entry in state.groups[group].entries.indices {
                    let countdown = state.groups[group].entries[entry].autoAnswer
                    state.groups[group].entries[entry].autoAnswer = sample(countdown)
                }
            }
            desiredState = state
        }
        if pendingAlert != nil || alertActivity != nil {
            alertCountdown = sample(alertCountdown)
            pendingAlert?.state.autoAnswer = alertCountdown
        }

        if nextIn.isFinite {
            countdownTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(max(1, nextIn)))
                guard !Task.isCancelled, let self else { return }
                self.countdownTask = nil
                self.sampleCountdowns()
                self.scheduleSync()
            }
        }
    }

    private func performAlert(state: ClowdyAlertAttributes.ContentState, alert: AlertConfiguration) async {
        let startAlertGeneration = alertGeneration
        if let current = alertActivity, current.activityState == .active {
            await current.update(.init(state: state, staleDate: nil), alertConfiguration: alert)
            if alertGeneration == startAlertGeneration {
                scheduleAlertEnd()
            }
            return
        }
        if let existing = Activity<ClowdyAlertAttributes>.activities.first(where: { $0.activityState == .active }) {
            for extra in Activity<ClowdyAlertAttributes>.activities where extra.id != existing.id {
                await extra.end(nil, dismissalPolicy: .immediate)
            }
            guard alertGeneration == startAlertGeneration else { return }
            alertActivity = existing
            watchAlertState(existing)
            await existing.update(.init(state: state, staleDate: nil), alertConfiguration: alert)
            if alertGeneration == startAlertGeneration {
                scheduleAlertEnd()
            }
            return
        }
        for stale in Activity<ClowdyAlertAttributes>.activities {
            await stale.end(nil, dismissalPolicy: .immediate)
        }
        guard alertGeneration == startAlertGeneration else { return }
        do {
            let created = try Activity.request(
                attributes: currentAlertAttributes(),
                content: .init(state: state, staleDate: nil),
                pushType: nil,
                style: .transient
            )
            if alertGeneration != startAlertGeneration {
                await created.end(nil, dismissalPolicy: .immediate)
                return
            }
            alertActivity = created
            watchAlertState(created)
            await created.update(.init(state: state, staleDate: nil), alertConfiguration: alert)
            if alertGeneration == startAlertGeneration {
                scheduleAlertEnd()
            }
        } catch {
            NSLog("Clowdy Activity alert failed: %@", String(describing: error))
        }
    }

    private func resetToIdleState() {
        generation &+= 1
        alertGeneration &+= 1
        alertEndTask?.cancel()
        alertEndTask = nil
        pendingAlert = nil
        needsAlertEnd = true
        needsMainCollapse = false
        desiredState = nil
        alertCountdown = nil
        sampleCountdowns()
        needsSync = true
    }

    func dismissInteraction(source: String) {
        if source == "alert" {
            alertGeneration &+= 1
            alertEndTask?.cancel()
            alertEndTask = nil
            pendingAlert = nil
            alertCountdown = nil
            sampleCountdowns()
            needsAlertEnd = true
            scheduleSync()
            return
        }
        needsMainCollapse = true
        scheduleSync()
    }

    func endImmediately() {
        resetToIdleState()
        scheduleSync()
    }

    func endSynchronously(timeoutSeconds: TimeInterval) {
        resetToIdleState()
        let priorSync = syncTask
        syncTaskToken &+= 1
        let token = syncTaskToken
        let sem = DispatchSemaphore(value: 0)
        syncTask = Task { @MainActor [weak self] in
            if let priorSync {
                await priorSync.value
            }
            if let self {
                await self.endAllActivities()
                await self.drainSyncWork()
                if self.syncTaskToken == token {
                    self.syncTask = nil
                }
            }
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

    private func drainSyncWork() async {
        while needsSync || pendingAlert != nil || needsAlertEnd || needsMainCollapse {
            if needsAlertEnd {
                needsAlertEnd = false
                await endAllAlertActivities()
            }
            if needsMainCollapse {
                needsMainCollapse = false
                let collapseGeneration = generation
                await endAllMainActivities()
                try? await Task.sleep(nanoseconds: 100_000_000)
                if !Task.isCancelled, generation == collapseGeneration, desiredState != nil {
                    needsSync = true
                }
            }
            if let queuedAlert = pendingAlert {
                pendingAlert = nil
                await performAlert(state: queuedAlert.state, alert: queuedAlert.alert)
            }
            if needsSync {
                needsSync = false
                if let current = alertActivity, current.activityState == .active {
                    var state = current.content.state
                    if state.kind == "attention", state.autoAnswer != alertCountdown {
                        state.autoAnswer = alertCountdown
                        await current.update(.init(state: state, staleDate: nil))
                    }
                }
                await syncOnce()
            }
        }
    }

    private func scheduleSync() {
        needsSync = true
        guard syncTask == nil else { return }
        syncTaskToken &+= 1
        let token = syncTaskToken
        syncTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.drainSyncWork()
            if self.syncTaskToken == token {
                self.syncTask = nil
            }
        }
    }

    private func endAllAlertActivities() async {
        let active = alertActivity
        alertActivity = nil
        if pendingAlert == nil, alertCountdown != nil {
            alertCountdown = nil
            sampleCountdowns()
        }
        if let active {
            await active.end(nil, dismissalPolicy: .immediate)
        }
        for stale in Activity<ClowdyAlertAttributes>.activities {
            await stale.end(nil, dismissalPolicy: .immediate)
        }
    }

    private func endAllMainActivities() async {
        let active = activity
        activity = nil
        if let active {
            await active.end(nil, dismissalPolicy: .immediate)
        }
        for stale in Activity<ClowdyActivityAttributes>.activities {
            await stale.end(nil, dismissalPolicy: .immediate)
        }
    }

    private func endAllActivities() async {
        await endAllAlertActivities()
        await endAllMainActivities()
    }

    private func syncOnce() async {
        let startGeneration = generation
        guard let target = desiredState else {
            await endAllMainActivities()
            return
        }

        if let current = activity, current.activityState == .active {
            if current.content.state != target {
                await current.update(.init(state: target, staleDate: nil))
            }
            return
        }

        if let activeExisting = Activity<ClowdyActivityAttributes>.activities.first(where: { $0.activityState == .active }) {
            for extra in Activity<ClowdyActivityAttributes>.activities where extra.id != activeExisting.id {
                await extra.end(nil, dismissalPolicy: .immediate)
            }
            guard generation == startGeneration, let latest = desiredState else { return }
            activity = activeExisting
            watchActivityState(activeExisting)
            await activeExisting.update(.init(state: latest, staleDate: nil))
            return
        }

        for stale in Activity<ClowdyActivityAttributes>.activities {
            await stale.end(nil, dismissalPolicy: .immediate)
        }

        guard generation == startGeneration, let latest = desiredState else {
            if desiredState == nil {
                await endAllMainActivities()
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
            watchActivityState(created)
        } catch {
            // Live Activities may fail with `unsupportedTarget` before activation; didBecomeActive retries when active.
            NSLog("Clowdy Activity.request deferred/failed: %@", String(describing: error))
        }
    }
}

private func parseGroups(from jsonString: String?) -> [ClowdyActivityAttributes.Group] {
    guard let jsonString, let data = jsonString.data(using: .utf8) else { return [] }
    do {
        return try JSONDecoder().decode([ClowdyActivityAttributes.Group].self, from: data)
    } catch {
        NSLog("Clowdy Activity groups are unreadable: %@", String(describing: error))
        return []
    }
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
    let contextAddress = context.map { UInt(bitPattern: $0) }
    let apply: @MainActor @Sendable () -> Void = {
        if let callback {
            let restoredContext = contextAddress.flatMap { UnsafeMutableRawPointer(bitPattern: $0) }
            ClowdyLiveActivityCoordinator.shared.setAvailabilityListener { available in
                callback(available, restoredContext)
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
    groupsJsonPtr: UnsafePointer<CChar>?,
    countdownFrom: Double,
    countdownAt: Double,
    refreshAlertCountdown: Bool,
    alertCountdownFrom: Double,
    alertCountdownAt: Double
) {
    guard #available(macOS 27.3, *) else { return }
    let headline = headlinePtr.map { String(cString: $0) } ?? "No activity"
    let groupsJson = groupsJsonPtr.map { String(cString: $0) }
    let countdown = questionCountdown(from: countdownFrom, at: countdownAt)
    let alertCountdown = questionCountdown(from: alertCountdownFrom, at: alertCountdownAt)
    let state = visible
        ? ClowdyActivityAttributes.ContentState(
            working: max(0, Int(working)),
            unread: max(0, Int(unread)),
            attention: max(0, Int(attention)),
            drafts: max(0, Int(drafts)),
            headline: headline,
            groups: parseGroups(from: groupsJson),
            autoAnswer: countdown
        )
        : nil
    let apply: @MainActor @Sendable () -> Void = {
        ClowdyLiveActivityCoordinator.shared.setDesiredState(
            state, refreshAlertCountdown: refreshAlertCountdown, nextAlertCountdown: alertCountdown
        )
    }
    if Thread.isMainThread {
        MainActor.assumeIsolated(apply)
    } else {
        DispatchQueue.main.async(execute: apply)
    }
}

private func questionCountdown(from: Double, at: Double) -> QuestionCountdown? {
    guard from.isFinite, at.isFinite, at > from else { return nil }
    return QuestionCountdown(from: from, at: at)
}

@_cdecl("clowdy_live_activity_notify")
public func clowdyLiveActivityNotify(
    kindPtr: UnsafePointer<CChar>?,
    titlePtr: UnsafePointer<CChar>?,
    bodyPtr: UnsafePointer<CChar>?,
    projectNamePtr: UnsafePointer<CChar>?,
    projectHue: Int32,
    projectPersonal: Bool,
    projectIconPathPtr: UnsafePointer<CChar>?,
    projectIdPtr: UnsafePointer<CChar>?,
    chatIdPtr: UnsafePointer<CChar>?,
    countdownFrom: Double,
    countdownAt: Double
) -> Bool {
    guard #available(macOS 27.3, *), clowdyLiveActivityAvailable() else { return false }
    let kind = kindPtr.map { String(cString: $0) } ?? "completion"
    let title = titlePtr.map { String(cString: $0) } ?? "Clowdy"
    let subtitle = bodyPtr.map { String(cString: $0) } ?? ""
    let projectName = projectNamePtr.map { String(cString: $0) } ?? ""
    let projectIconPath = projectIconPathPtr.map { String(cString: $0) } ?? ""
    let projectId = projectIdPtr.map { String(cString: $0) } ?? ""
    let chatId = chatIdPtr.map { String(cString: $0) } ?? ""
    let alertState = ClowdyAlertAttributes.ContentState(
        kind: kind,
        title: title,
        subtitle: subtitle,
        projectName: projectName,
        projectHue: Int(projectHue),
        projectPersonal: projectPersonal,
        projectIconPath: projectIconPath,
        projectId: projectId,
        chatId: chatId,
        autoAnswer: questionCountdown(from: countdownFrom, at: countdownAt)
    )
    if Thread.isMainThread {
        MainActor.assumeIsolated {
            ClowdyLiveActivityCoordinator.shared.triggerAlert(state: alertState)
        }
    } else {
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                ClowdyLiveActivityCoordinator.shared.triggerAlert(state: alertState)
            }
        }
    }
    return true
}

@_cdecl("clowdy_live_activity_dismiss")
public func clowdyLiveActivityDismiss(sourcePtr: UnsafePointer<CChar>?) {
    guard #available(macOS 27.3, *) else { return }
    let source = sourcePtr.map { String(cString: $0) } ?? "island"
    if Thread.isMainThread {
        MainActor.assumeIsolated {
            ClowdyLiveActivityCoordinator.shared.dismissInteraction(source: source)
        }
    } else {
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                ClowdyLiveActivityCoordinator.shared.dismissInteraction(source: source)
            }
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
            ClowdyLiveActivityCoordinator.shared.endImmediately()
        }
    } else {
        DispatchQueue.main.async {
            ClowdyLiveActivityCoordinator.shared.endImmediately()
        }
    }
}
