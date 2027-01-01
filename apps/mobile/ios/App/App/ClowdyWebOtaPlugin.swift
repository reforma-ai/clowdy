@preconcurrency import Capacitor
import Foundation

@objc(ClowdyWebOtaPlugin)
public class ClowdyWebOtaPlugin: CAPPlugin, CAPBridgedPlugin, @unchecked Sendable {
    public let identifier = "ClowdyWebOtaPlugin"
    public let jsName = "ClowdyWebOta"
    public let pluginMethods: [CAPPluginMethod] = [
        "getState", "setChannel", "checkAndInstall", "applyUpdate", "confirmBoot",
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    // Serial and shared by every instance: a second check waits for the first and then finds its bundle installed.
    private static let installQueue = DispatchQueue(label: "app.clowdy.mobile.web-ota", qos: .utility)

    @objc public func getState(_ call: CAPPluginCall) { resolveState(call) }

    @objc public func setChannel(_ call: CAPPluginCall) {
        guard let channel = WebOtaChannel(rawValue: call.getString("channel") ?? "") else {
            call.reject("Invalid update channel")
            return
        }
        do {
            try WebOtaManager.shared.setChannel(channel)
            resolveState(call)
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    @objc public func checkAndInstall(_ call: CAPPluginCall) {
        var channel: WebOtaChannel?
        if let raw = call.getString("channel") {
            channel = WebOtaChannel(rawValue: raw)
            guard channel != nil else {
                call.reject("Invalid update channel")
                return
            }
        }
        let allowDowngrade = call.getBool("allowDowngrade") ?? false
        Self.installQueue.async { [channel] in
            do {
                let outcome = try WebOtaManager.shared.checkAndInstall(
                    channel: channel, allowDowngrade: allowDowngrade)
                call.resolve(Self.payload(outcome))
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc public func applyUpdate(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let controller = self.bridge?.viewController as? CAPBridgeViewController else {
                call.reject("The app is not ready to reload")
                return
            }
            do {
                let path = try WebOtaManager.shared.beginApply()
                // The answer has to reach the page before the reload drops it.
                call.resolve()
                // Sets the bridge's server base path, then loads the start page on the next main queue turn.
                controller.setServerBasePath(path: path)
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc public func confirmBoot(_ call: CAPPluginCall) {
        do {
            try WebOtaManager.shared.confirmBoot()
            call.resolve()
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    private func resolveState(_ call: CAPPluginCall) {
        do {
            let state = try WebOtaManager.shared.snapshot()
            call.resolve([
                "enabled": state.enabled,
                "channel": state.channel.rawValue,
                "shellVersion": state.shellVersion,
                "activeVersion": Self.nullable(state.running?.version),
                "activeChannel": Self.nullable(state.running?.channel.rawValue),
                "usingOta": state.running != nil,
                "canSelectDev": state.canSelectDev,
                "readyVersion": Self.nullable(state.ready?.version),
                "readyChannel": Self.nullable(state.ready?.channel.rawValue),
                "lastError": Self.nullable(state.lastError),
            ])
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    private static func payload(_ outcome: WebOtaManager.Outcome) -> [String: Any] {
        switch outcome {
        case .disabled:
            return ["status": "disabled"]
        case .current(let channel, let version):
            return ["status": "current", "channel": channel.rawValue, "version": nullable(version)]
        case .ready(let bundle):
            return ["status": "ready", "channel": bundle.channel.rawValue, "version": bundle.version]
        case .shellUpdateRequired(let bundle, let minShell):
            return [
                "status": "shell-update-required", "channel": bundle.channel.rawValue, "version": bundle.version,
                "minShell": minShell,
            ]
        }
    }

    private static func nullable(_ value: Any?) -> Any { value ?? NSNull() }
}
