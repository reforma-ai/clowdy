import AppKit

/// The desktop supplies grants outside tool arguments. The helper checks the
/// resolved app identity before reading a window or delivering input.
final class HostedAccess {
    static let enabled = ProcessInfo.processInfo.environment["CLOWDY_NATIVE_HOST_PID"] != nil
    // Only the serial tools/call loop creates or uses this context.
    static var current: HostedAccess?

    private static let protectedIDs: Set<String> = [
        "com.apple.terminal", "com.googlecode.iterm2", "dev.warp.warp-stable", "dev.warp.warp-preview",
        "com.mitchellh.ghostty", "org.alacritty", "com.github.wez.wezterm", "net.kovidgoyal.kitty",
        "co.zeit.hyper", "com.raphaelamorim.rio", "com.tabby", "sh.waveterm.waveterm", "dev.commandline.waveterm",
        "com.apple.scripteditor2", "com.apple.automator", "com.apple.automator.runner", "com.apple.shortcuts",
        "com.apple.passwords", "com.apple.keychainaccess", "com.agilebits.onepassword7",
        "com.1password.1password", "com.bitwarden.desktop", "me.proton.pass.electron", "ch.protonmail.pass",
        "org.keepassxc.keepassxc", "com.hicknhacksoftware.macpass", "com.markmcguill.strongbox",
        "com.markmcguill.strongbox.pro", "com.lastpass.lastpass", "com.dashlane.dashlanephonefinal",
        "com.dashlane.dashlane", "com.keepersecurity.passwordmanager", "com.keepersecurity.keeperpasswordmanager",
        "com.callpod.keeper.mac", "com.nordsec.nordpass", "com.nordpass.macos.nordpass",
        "in.sinew.enpass-desktop.app", "in.sinew.enpass-desktop", "com.siber.roboform",
        "com.outercorner.secrets", "com.outercorner.secrets4",
        "me.proton.authenticator", "ch.proton.authenticator", "com.google.authenticator", "io.ente.auth",
        "com.authy.authy-mac", "com.authy.authy", "com.twofas.auth", "com.twofas.twofas",
        "com.neighborhood.steptwo", "com.michaeltyson.steptwo", "com.microsoft.authenticator",
        "com.duosecurity.duomobile", "com.yubico.yubioath",
        "com.apple.securityagent", "com.apple.coreservicesuiagent", "com.apple.authorizationhost",
        "com.apple.security.keychain-circle-notification", "com.apple.localauthentication.uiagent",
        "com.apple.coreauthenticationui",
        "app.clowdy.desktop", "app.clowdy.desktop.agent-cursor", "com.github.electron",
    ]
    private static let protectedNames: Set<String> = [
        "terminal", "iterm", "iterm2", "warp", "ghostty", "alacritty", "wezterm", "kitty", "hyper", "rio",
        "tabby", "waveterm", "script editor", "automator", "shortcuts",
        "passwords", "keychain access", "1password", "bitwarden", "proton pass", "keepassxc", "macpass",
        "strongbox", "lastpass", "dashlane", "keeper", "keeper password manager", "nordpass", "enpass",
        "roboform", "secrets",
        "proton authenticator", "google authenticator", "ente auth", "authy", "twilio authy",
        "2fas", "2fas auth", "step two", "microsoft authenticator", "duo mobile", "yubico authenticator",
        "securityagent", "authorizationhost", "coreservicesuiagent",
    ]

    static func isProtected(name: String, id: String) -> Bool {
        let name = name.lowercased(), id = id.lowercased()
        return protectedIDs.contains(id) || protectedNames.contains(name) || name.hasPrefix("clowdy")
    }

    private let apps: Set<String>
    private let foreground: String?
    private(set) var challenge: [String: String]?

    init(_ grants: [String: Any]) {
        apps = Set(grants["apps"] as? [String] ?? [])
        foreground = grants["foreground"] as? String
    }

    func check(name: String, id: String, activate: Bool = false) -> String? {
        let key = id.lowercased()
        if Self.isProtected(name: name, id: key) {
            return "error: \(name) is protected by Clowdy's Computer Use settings"
        }
        guard !key.isEmpty else { return "error: Clowdy could not verify this app's identity" }
        let needsApp = !apps.contains(key)
        if !needsApp && (!activate || foreground == key) { return nil }
        challenge = ["kind": needsApp ? "app" : "foreground", "id": key, "name": name]
        return "error: Computer Use needs your approval to use \(name)"
    }

    func call(_ name: String, _ args: [String: Any]) -> [String: Any] {
        Self.current = self
        defer { Self.current = nil }
        switch name {
        case "click", "type_text", "press_key", "paste", "scroll", "set_value", "select_text_exact", "secondary_action":
            guard let id = args["element_id"] as? String,
                  let pid = Registry.get(id).flatMap({ pidOf($0) }) ?? Registry.text(id)?.pid,
                  let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
                return textResult("error: read this app again before using that element", isError: true)
            }
            if let refusal = PolicyStore.checkApp(app) { return denied(refusal) }
        case "list_apps":
            return callTool("list_apps_structured", args)
        case "list_apps_structured", "launch_app", "activate_app", "get_app_state",
             "screenshot", "list_app_windows", "select_app_window", "window_screenshot",
             "window_click", "window_drag", "window_scroll":
            break // Window and app tools check their resolved target in PolicyStore.
        default:
            return textResult("error: this operation is unavailable through Clowdy Computer Use", isError: true)
        }
        var args = args
        args.removeValue(forKey: "return_state")
        var result = callTool(name, args)
        if result["isError"] as? Bool == true, let challenge { result["approval"] = challenge }
        return result
    }

    private func denied(_ refusal: String) -> [String: Any] {
        var result = textResult(refusal, isError: true)
        if let challenge { result["approval"] = challenge }
        return result
    }
}
