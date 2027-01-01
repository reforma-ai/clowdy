import Foundation

/// One installed web bundle. Only its identity is stored, as the app's container path changes between installs.
struct WebOtaBundle: Codable, Equatable, Sendable {
    let channel: WebOtaChannel
    let version: Int
    var key: String { "\(channel.rawValue):\(version)" }
    var folder: String { "\(channel.rawValue)-\(version)" }
}

private struct WebOtaState: Codable {
    var channel = WebOtaChannel.stable
    /// The app build that wrote this state. Another build starts from its own bundled files.
    var shellVersion: String?
    var bundleVersion: String?
    /// What the next launch loads. None means the files bundled with the app.
    var active: WebOtaBundle?
    /// The last bundle that started, to go back to.
    var previous: WebOtaBundle?
    /// Equal to `active` until that bundle confirms that it started.
    var pending: WebOtaBundle?
    var pendingAttempts = 0
    var blocked: [String] = []
    var lastError: String?
}

/// Owns the web bundles on disk and decides which one the app loads.
///
/// The lock guards the state and is never held during a download or an extraction. Installs come one at a time from
/// the plugin's serial queue. Capacitor's own `serverBasePath` setting is not used.
final class WebOtaManager: @unchecked Sendable {
    typealias Download = @Sendable (_ url: URL, _ limit: Int, _ destination: URL) throws -> Void

    enum Outcome: Equatable {
        case disabled
        case current(WebOtaChannel, version: Int?)
        case ready(WebOtaBundle)
        case shellUpdateRequired(WebOtaBundle, minShell: String)
    }

    struct Snapshot {
        let enabled: Bool
        let channel: WebOtaChannel
        let shellVersion: String
        let running: WebOtaBundle?
        let canSelectDev: Bool
        let ready: WebOtaBundle?
        let lastError: String?
    }

    static let shared = WebOtaManager()

    let shellVersion: String
    let bundleVersion: String
    /// The version of the web files bundled with the app, or 0 when the build did not record it.
    private let bundledWebVersion: Int
    private let keys: [WebOtaChannel: String]
    private let root: URL
    private let download: Download

    private let lock = NSLock()
    private var cached: WebOtaState?
    private var started = false
    /// The bundle in the web view now, while `active` may already be a newer one that waits for a reload.
    private var running: WebOtaBundle?

    private convenience init() {
        let info = Bundle.main.infoDictionary ?? [:]
        let text = { (key: String) in
            (info[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let support =
            FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
            .appendingPathComponent("Library/Application Support", isDirectory: true)
        self.init(
            shellVersion: text("ClowdyShellVersion"), bundleVersion: text("CFBundleVersion"),
            // A release script can write the number as a string.
            bundledWebVersion: info["ClowdyBundledWebVersion"] as? Int ?? Int(text("ClowdyBundledWebVersion")) ?? 0,
            stableKey: text("ClowdyOtaPublicKey"), devKey: text("ClowdyDevOtaPublicKey"),
            root: support.appendingPathComponent("clowdy-ota", isDirectory: true),
            download: { try WebOtaDownloader.download($0, limit: $1, to: $2) })
    }

    init(
        shellVersion: String, bundleVersion: String, bundledWebVersion: Int, stableKey: String, devKey: String,
        root: URL, download: @escaping Download
    ) {
        self.shellVersion = shellVersion
        self.bundleVersion = bundleVersion
        self.bundledWebVersion = bundledWebVersion
        keys = [.stable: stableKey, .dev: devKey].filter { !$0.value.isEmpty }
        self.root = root
        self.download = download
    }

    // MARK: Startup

    /// Chooses the bundle for this launch and returns its folder, or nil for the files bundled with the app.
    ///
    /// Runs on main before the web view loads. A launch counts once, even when the system makes the screen again.
    func prepareOnStartup(shellVersion: String, bundleVersion: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        if started { return running.map { folder($0).path } }
        started = true

        // Unreadable state (before the first unlock, for one) is left as it is for the next launch.
        guard var state = try? load() else { return nil }
        let counting = state.pending != nil
        var changed = false
        if state.shellVersion != shellVersion || state.bundleVersion != bundleVersion {
            let channel = state.channel
            state = WebOtaState()
            state.channel = channel
            state.shellVersion = shellVersion
            state.bundleVersion = bundleVersion
            changed = true
        } else if let pending = state.pending {
            state.pendingAttempts += 1
            changed = true
            if state.pendingAttempts >= 2 {
                if !state.blocked.contains(pending.key) { state.blocked.append(pending.key) }
                state.lastError = "Update \(pending.version) didn't start and was rolled back"
                fallBack(&state)
            }
        }
        if let active = state.active, !isInstalled(active) {
            fallBack(&state)
            changed = true
        }
        if changed {
            do {
                try save(state)
            } catch {
                // An attempt that cannot be recorded could repeat forever, so an unproven bundle does not run.
                if counting { return nil }
            }
            // A rolled back or outdated bundle goes away together with what an interrupted install left.
            running = state.active
            prune(state)
        }
        running = state.active
        return running.map { folder($0).path }
    }

    private func fallBack(_ state: inout WebOtaState) {
        state.active = state.previous.flatMap { isInstalled($0) ? $0 : nil }
        state.previous = nil
        state.pending = nil
        state.pendingAttempts = 0
    }

    /// The running bundle works. One that is installed and waits for a reload has not started yet, so it stays pending.
    func confirmBoot() throws {
        try update { state in
            guard let pending = state.pending, pending == running else { return }
            state.pending = nil
            state.pendingAttempts = 0
        }
    }

    // MARK: State

    func snapshot() throws -> Snapshot {
        lock.lock()
        defer { lock.unlock() }
        let state = try load()
        return Snapshot(
            enabled: keys[.stable] != nil, channel: state.channel, shellVersion: shellVersion, running: running,
            canSelectDev: keys[.dev] != nil, ready: state.active == running ? nil : state.active,
            lastError: state.lastError)
    }

    func setChannel(_ channel: WebOtaChannel) throws {
        guard channel == .stable || keys[.dev] != nil else {
            throw WebOtaError("This app can't use the Nightly channel")
        }
        try update { state in
            state.channel = channel
            if let active = state.active, active != running, active.channel != channel { unstage(&state) }
            return state
        } then: {
            prune($0)
        }
    }

    /// Call with the lock held. Drops the bundle that waits for a reload, so the next launch loads what runs now.
    private func unstage(_ state: inout WebOtaState) {
        // `activate` keeps the running bundle as `previous` once it has started. Otherwise it is still unproven.
        let proven = running == nil || state.previous == running
        state.active = running
        state.pending = proven ? nil : running
        state.pendingAttempts = 0
        if state.previous == running { state.previous = nil }
    }

    /// Marks the installed bundle as running and returns its folder for the web view to load.
    func beginApply() throws -> String {
        try update { state in
            guard let active = state.active, isInstalled(active) else {
                throw WebOtaError("No update is ready to install")
            }
            // This load is the bundle's first start, so a launch that follows without a confirmation rolls it back.
            if state.pending == active { state.pendingAttempts = max(state.pendingAttempts, 1) }
            return active
        } then: { active in
            running = active
            return folder(active).path
        }
    }

    // MARK: Install

    /// Blocks for the whole download. Call it from one serial queue.
    func checkAndInstall(channel requested: WebOtaChannel?, allowDowngrade: Bool) throws -> Outcome {
        do {
            let selected = try snapshot().channel
            let outcome = try install(
                channel: requested ?? selected, selected: selected, allowDowngrade: allowDowngrade)
            try update { $0.lastError = nil }
            return outcome
        } catch {
            try? update { $0.lastError = error.localizedDescription }
            throw error
        }
    }

    private func install(channel: WebOtaChannel, selected: WebOtaChannel, allowDowngrade: Bool) throws -> Outcome {
        guard let key = keys[channel] else { return .disabled }
        guard let shell = WebOtaShellVersion(shellVersion) else {
            throw WebOtaError("The version of this app is invalid")
        }

        let staging = root.appendingPathComponent("staging", isDirectory: true)
        try createRoot()
        try? FileManager.default.removeItem(at: staging)
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: staging) }

        let release = channel == .stable ? "mobile-ota" : "mobile-ota-dev"
        let feed = "https://github.com/reforma-ai/clowdy/releases/download/\(release)/"
        let envelope = staging.appendingPathComponent("manifest.json")
        do {
            try fetch(feed + "manifest.json", limit: 4 * 1024 * 1024, to: envelope)
        } catch is WebOtaFileMissing {
            return .current(channel, version: try snapshot().running?.version)
        }
        let manifest = try WebOtaManifest.open(Data(contentsOf: envelope), publicKey: key, channel: channel)
        let bundle = WebOtaBundle(channel: channel, version: manifest.version)

        guard let minShell = WebOtaShellVersion(manifest.minShell), minShell <= shell else {
            return .shellUpdateRequired(bundle, minShell: manifest.minShell)
        }
        if let settled = try settle(bundle, selected: selected, allowDowngrade: allowDowngrade) { return settled }

        let archive = staging.appendingPathComponent("bundle.zip")
        try fetch(feed + manifest.archive.name, limit: manifest.archive.size, to: archive)
        let unpacked = staging.appendingPathComponent("bundle", isDirectory: true)
        try WebOtaZip.extract(archive, manifest: manifest, to: unpacked)

        let target = folder(bundle)
        try FileManager.default.createDirectory(
            at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        // Only a folder the state does not know can be here, as `settle` answers for the others.
        if FileManager.default.fileExists(atPath: target.path) { try FileManager.default.removeItem(at: target) }
        try FileManager.default.moveItem(at: unpacked, to: target)
        do {
            try activate(bundle, selected: selected)
        } catch {
            try? FileManager.default.removeItem(at: target)
            throw error
        }
        return .ready(bundle)
    }

    private func fetch(_ address: String, limit: Int, to destination: URL) throws {
        guard let url = URL(string: address) else { throw WebOtaError("The update address is invalid") }
        try download(url, limit, destination)
    }

    /// The answer when the offered bundle needs no download: it is refused, or its files are already here.
    private func settle(
        _ bundle: WebOtaBundle, selected: WebOtaChannel, allowDowngrade: Bool
    ) throws -> Outcome? {
        lock.lock()
        let result = Result { try load() }
        let running = running
        lock.unlock()
        let state = try result.get()

        if let active = state.active, isInstalled(active) {
            let waiting = active != running
            let refused =
                bundle == active || state.blocked.contains(bundle.key)
                || (bundle.channel == active.channel && bundle.version < active.version && !allowDowngrade)
            if refused { return waiting ? .ready(active) : .current(active.channel, version: active.version) }
        } else if state.blocked.contains(bundle.key) {
            return .current(bundle.channel, version: nil)
        } else if bundle.channel == .stable, !allowDowngrade, bundle.version <= bundledWebVersion {
            // The files bundled with the app are as new as the feed.
            return .current(bundle.channel, version: nil)
        }
        guard bundle == running || bundle == state.previous, isInstalled(bundle) else { return nil }
        try activate(bundle, selected: selected)
        return bundle == running ? .current(bundle.channel, version: bundle.version) : .ready(bundle)
    }

    /// Points the next launch at a bundle whose files are in place. `selected` is the channel when the check began.
    private func activate(_ bundle: WebOtaBundle, selected: WebOtaChannel) throws {
        try update { state in
            // A switch during the download found nothing to drop yet, so its result is dropped here.
            guard state.channel == selected || state.channel == bundle.channel else {
                throw WebOtaError("The update channel changed during the download")
            }
            // Go back only to a bundle that has started, so an update over an unproven one keeps the older fallback.
            let proven = state.pending == nil ? state.active : state.previous
            state.previous = proven == bundle ? nil : proven
            state.active = bundle
            // The bundle in the web view is installing this, so returning to it needs no new proof.
            state.pending = bundle == running ? nil : bundle
            state.pendingAttempts = 0
            return state
        } then: {
            prune($0)
        }
    }

    // MARK: Files

    private var stateFile: URL { root.appendingPathComponent("clowdy_web_ota_state.json") }
    private var bundles: URL { root.appendingPathComponent("bundles", isDirectory: true) }
    private func folder(_ bundle: WebOtaBundle) -> URL {
        bundles.appendingPathComponent(bundle.folder, isDirectory: true)
    }
    private func isInstalled(_ bundle: WebOtaBundle) -> Bool {
        FileManager.default.fileExists(atPath: folder(bundle).appendingPathComponent("index.html").path)
    }

    /// Bundles can be downloaded again, so none of this goes into a backup.
    private func createRoot() throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        var folder = root
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
    }

    /// Call with the lock held. A missing file is a new install. One that is there but can't be read is an error, so
    /// that it is never replaced by an empty state.
    private func load() throws -> WebOtaState {
        if let cached { return cached }
        guard FileManager.default.fileExists(atPath: stateFile.path) else { return WebOtaState() }
        let data = try Data(contentsOf: stateFile)
        let state = (try? JSONDecoder().decode(WebOtaState.self, from: data)) ?? WebOtaState()
        cached = state
        return state
    }

    /// Call with the lock held.
    private func save(_ state: WebOtaState) throws {
        try createRoot()
        try JSONEncoder().encode(state).write(to: stateFile, options: .atomic)
        cached = state
    }

    private func update(_ change: (inout WebOtaState) throws -> Void) throws {
        try update(change, then: { _ in })
    }

    /// Changes and saves the state as one step, then runs `then` before the lock opens, only if the save worked.
    private func update<Value, Output>(
        _ change: (inout WebOtaState) throws -> Value, then: (Value) throws -> Output
    ) throws -> Output {
        lock.lock()
        defer { lock.unlock() }
        var state = try load()
        let value = try change(&state)
        try save(state)
        return try then(value)
    }

    /// Call with the lock held. Keeps the active, previous and running bundles.
    private func prune(_ state: WebOtaState) {
        let kept = Set([state.active, state.previous, running].compactMap { $0?.folder })
        for name in (try? FileManager.default.contentsOfDirectory(atPath: bundles.path)) ?? []
        where !kept.contains(name) {
            try? FileManager.default.removeItem(at: bundles.appendingPathComponent(name))
        }
    }
}
