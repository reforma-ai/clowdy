@preconcurrency import Capacitor
import CryptoKit
import Foundation
import LocalAuthentication
import Security
import UserNotifications

// Each connection owns a serial URLSession delegate queue. The registry lock only
// protects ownership, never network I/O or calls into the JavaScript bridge.
@objc(ClowdyNativePlugin)
public class ClowdyNativePlugin: CAPPlugin, CAPBridgedPlugin, @unchecked Sendable {
    public let identifier = "ClowdyNativePlugin"
    public let jsName = "ClowdyNative"
    public let pluginMethods: [CAPPluginMethod] = [
        "httpRequest", "httpCancel", "httpStreamStart", "httpStreamCancel",
        "wsConnect", "wsSend", "wsClose", "wsCloseAll",
        "secretGet", "secretSet", "secretDelete", "isPushConfigured",
        "showStatusNotification", "cacheSpaceIcon", "clearSpaceIcon",
        "sshKeyCapabilities", "sshKeyList", "sshKeyCreate", "sshKeyDelete", "sshKeySign",
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }
    private let lock = NSLock()
    private let listenerLock = NSRecursiveLock()
    private var requests: [String: NativeHTTP] = [:]
    private var sockets: [String: NativeSocket] = [:]

    // CAPPlugin.eventListeners is an unsynchronized NSMutableDictionary mutated on Capacitor's bridge queue
    // and cleared on main during WebView navigation resets. Guard every access with a leaf lock.
    @objc public override func addListener(_ call: CAPPluginCall) {
        listenerLock.lock()
        defer { listenerLock.unlock() }
        super.addListener(call)
    }

    @objc public override func removeListener(_ call: CAPPluginCall) {
        listenerLock.lock()
        defer { listenerLock.unlock() }
        super.removeListener(call)
    }

    @objc public override func removeAllListeners(_ call: CAPPluginCall?) {
        listenerLock.lock()
        eventListeners?.removeAllObjects()
        listenerLock.unlock()
        call?.resolve()
    }

    fileprivate func emit(_ eventName: String, data: [String: Any]) {
        let payload = EventPayload(data: data)
        if let capacitorBridge = bridge as? CapacitorBridge {
            capacitorBridge.dispatchQueue.async { [weak self] in
                self?.deliverEvent(eventName, data: payload.data)
            }
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.deliverEvent(eventName, data: payload.data)
            }
        }
    }

    private func deliverEvent(_ eventName: String, data: [String: Any]) {
        listenerLock.lock()
        let calls = (eventListeners?.object(forKey: eventName) as? [CAPPluginCall]) ?? []
        listenerLock.unlock()
        for call in calls {
            call.successHandler(CAPPluginCallResult(data), call)
        }
    }

    private func request(_ call: CAPPluginCall, streaming: Bool) {
        guard let id = call.getString("requestId"), let raw = call.getString("url"),
            let url = URL(string: raw), ["http", "https"].contains(url.scheme?.lowercased() ?? "")
        else {
            call.reject("Invalid HTTP request")
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = call.getString("method") ?? "GET"
        let timeoutMs = call.getInt("timeoutMs") ?? (streaming ? 0 : 60_000)
        guard timeoutMs >= 0 else {
            call.reject("Invalid timeout")
            return
        }
        // URLRequest's zero interval is not an unlimited idle timeout.
        request.timeoutInterval = timeoutMs == 0 ? 86400 : Double(timeoutMs) / 1000
        for (key, value) in call.getObject("headers") ?? [:] where key.lowercased() != "origin" {
            if let value = value as? String { request.setValue(value, forHTTPHeaderField: key) }
        }
        if let encoded = call.getString("bodyBase64") {
            guard let body = Data(base64Encoded: encoded) else {
                call.reject("Invalid base64 body")
                return
            }
            request.httpBody = body
        }
        let transfer = NativeHTTP(
            plugin: self, id: id, call: call, streaming: streaming,
            follow: !streaming && call.getString("redirect") == "follow")
        lock.lock()
        guard requests[id] == nil else {
            lock.unlock()
            call.reject("Duplicate request ID")
            return
        }
        requests[id] = transfer
        transfer.prepare(request)
        lock.unlock()
        transfer.start()
    }
    fileprivate func removeRequest(_ id: String, transfer: NativeHTTP) {
        lock.lock()
        defer { lock.unlock() }
        if requests[id] === transfer { requests.removeValue(forKey: id) }
    }
    @objc public func httpRequest(_ call: CAPPluginCall) { request(call, streaming: false) }
    @objc public func httpStreamStart(_ call: CAPPluginCall) { request(call, streaming: true) }
    @objc public func httpCancel(_ call: CAPPluginCall) {
        lock.lock()
        let transfer = requests.removeValue(forKey: call.getString("requestId") ?? "")
        lock.unlock()
        transfer?.cancel()
        call.resolve()
    }
    @objc public func httpStreamCancel(_ call: CAPPluginCall) { httpCancel(call) }
    @objc public func wsConnect(_ call: CAPPluginCall) {
        guard let id = call.getString("socketId"), let raw = call.getString("url"),
            let url = URL(string: raw), ["ws", "wss"].contains(url.scheme?.lowercased() ?? "")
        else {
            call.reject("Invalid WebSocket URL")
            return
        }
        var request = URLRequest(url: url)
        for (key, value) in call.getObject("headers") ?? [:] where key.lowercased() != "origin" {
            if let value = value as? String { request.setValue(value, forHTTPHeaderField: key) }
        }
        if let protocols = call.getArray("protocols", String.self), !protocols.isEmpty {
            request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
        }
        let socket = NativeSocket(plugin: self, id: id, request: request)
        lock.lock()
        guard sockets[id] == nil else {
            lock.unlock()
            call.reject("Duplicate socket ID")
            return
        }
        sockets[id] = socket
        lock.unlock()
        socket.start()
        call.resolve()
    }
    fileprivate func removeSocket(_ id: String, socket: NativeSocket) {
        lock.lock()
        defer { lock.unlock() }
        if sockets[id] === socket { sockets.removeValue(forKey: id) }
    }
    @objc public func wsSend(_ call: CAPPluginCall) {
        lock.lock()
        let socket = sockets[call.getString("socketId") ?? ""]
        lock.unlock()
        guard let socket else {
            call.reject("WebSocket is closed")
            return
        }
        socket.send(call)
    }
    @objc public func wsClose(_ call: CAPPluginCall) {
        lock.lock()
        let socket = sockets[call.getString("socketId") ?? ""]
        lock.unlock()
        socket?.close(code: call.getInt("code") ?? 1000, reason: call.getString("reason") ?? "")
        call.resolve()
    }
    @objc public func wsCloseAll(_ call: CAPPluginCall) {
        lock.lock()
        let active = Array(sockets.values)
        lock.unlock()
        for socket in active { socket.close(code: 1000, reason: "") }
        call.resolve()
    }
    private func keychainQuery(_ key: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "app.clowdy.mobile", kSecAttrAccount as String: key,
        ]
    }
    @objc public func secretGet(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else {
            call.reject("Missing key")
            return
        }
        var query = keychainQuery(key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            call.resolve(["value": NSNull()])
            return
        }
        guard status == errSecSuccess, let data = item as? Data, let value = String(data: data, encoding: .utf8) else {
            call.reject("Couldn't read secure credential (\(status))")
            return
        }
        call.resolve(["value": value])
    }
    @objc public func secretSet(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), let value = call.getString("value") else {
            call.reject("Missing key or value")
            return
        }
        let query = keychainQuery(key)
        let attributes: [String: Any] = [
            kSecValueData as String: Data(value.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil)
        }
        guard status == errSecSuccess else {
            call.reject("Couldn't store secure credential (\(status))")
            return
        }
        call.resolve()
    }
    @objc public func secretDelete(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else {
            call.reject("Missing key")
            return
        }
        let status = SecItemDelete(keychainQuery(key) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            call.reject("Couldn't remove secure credential (\(status))")
            return
        }
        call.resolve()
    }
    @objc public func isPushConfigured(_ call: CAPPluginCall) {
        call.resolve(["configured": true])
    }

    private let iconCacheQueue = DispatchQueue(label: "app.clowdy.mobile.space-icons", qos: .utility)

    private func iconCacheKeys(_ call: CAPPluginCall) -> [String]? {
        guard let raw = call.getArray("keys", String.self) else { return nil }
        guard (1...SpaceNotificationIcons.maxKeysPerCall).contains(raw.count) else { return nil }
        let filtered = raw.filter { !$0.isEmpty && $0.count <= 512 }
        return filtered.isEmpty ? nil : filtered
    }

    @objc public func cacheSpaceIcon(_ call: CAPPluginCall) {
        guard let keys = iconCacheKeys(call),
              let encoded = call.getString("pngBase64"),
              encoded.count <= 240_000,
              let data = Data(base64Encoded: encoded),
              SpaceNotificationIcons.isValidPng(data)
        else {
            call.reject("Invalid space icon")
            return
        }
        iconCacheQueue.async {
            do {
                try SpaceNotificationIcons.save(keys: keys, pngData: data)
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc public func clearSpaceIcon(_ call: CAPPluginCall) {
        guard let keys = iconCacheKeys(call) else {
            call.reject("Invalid space icon keys")
            return
        }
        iconCacheQueue.async {
            SpaceNotificationIcons.delete(keys: keys)
            call.resolve()
        }
    }

    @objc public func showStatusNotification(_ call: CAPPluginCall) {
        guard let extra = call.getObject("extra"),
              let projectId = extra["projectId"] as? String, !projectId.isEmpty, projectId.count <= 200,
              let chatId = extra["chatId"] as? String, !chatId.isEmpty, chatId.count <= 200,
              let title = call.getString("title"),
              let body = call.getString("body"),
              let kind = call.getString("kind"), !kind.isEmpty
        else {
            call.reject("Invalid notification")
            return
        }
        let daemonId = extra["daemonId"] as? String
        let space = call.getString("space")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let machineId = call.getString("machineId")
        let sound = call.getBool("sound") ?? false

        iconCacheQueue.async {
            var capExtra: [String: String] = ["projectId": projectId, "chatId": chatId]
            if let daemonId, !daemonId.isEmpty { capExtra["daemonId"] = daemonId }

            let mutable = UNMutableNotificationContent()
            mutable.title = title
            mutable.body = body
            if let space, !space.isEmpty { mutable.subtitle = space }
            if sound { mutable.sound = .default }
            mutable.userInfo = [
                "cap_schedule": [String: String](),
                "cap_extra": capExtra,
            ]

            let content: UNNotificationContent = kind == "ssh-approval"
                ? mutable
                : SpaceNotificationIcons.applyCommunicationStyle(
                    to: mutable,
                    title: title,
                    body: body,
                    spaceName: space,
                    machineId: machineId,
                    projectId: projectId,
                    chatId: chatId
                )
            let request = UNNotificationRequest(identifier: chatId, content: content, trigger: nil)
            UNUserNotificationCenter.current().add(request) { error in
                if let error {
                    call.reject(error.localizedDescription)
                } else {
                    call.resolve()
                }
            }
        }
    }

    // Signing waits for the user, so it has its own queue and never holds up the list. Both queues are serial:
    // the key list is read, changed and written back as one step, and prompts come one after another.
    private let sshKeyQueue = DispatchQueue(label: "app.clowdy.mobile.ssh-keys", qos: .userInitiated)
    private let sshSignQueue = DispatchQueue(label: "app.clowdy.mobile.ssh-sign", qos: .userInitiated)

    @objc public func sshKeyCapabilities(_ call: CAPPluginCall) {
        sshKeyQueue.async {
            let context = LAContext()
            var biometric = "none"
            if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) {
                switch context.biometryType {
                case .faceID: biometric = "faceId"
                case .touchID: biometric = "touchId"
                default: break
                }
            }
            let hardware = SecureEnclaveKeys.isAvailable
            // A passcode is enough: it is what confirms a request when biometrics are off or locked out.
            let hasPasscode = LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
            call.resolve(["supported": hardware && hasPasscode, "biometric": biometric, "hardwareBacked": hardware])
        }
    }
    @objc public func sshKeyList(_ call: CAPPluginCall) {
        sshKeyQueue.async {
            do {
                let keys = try SecureEnclaveKeys.list()
                call.resolve(["keys": keys.map(\.payload)])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
    @objc public func sshKeyCreate(_ call: CAPPluginCall) {
        let name = (call.getString("name") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...100).contains(name.utf16.count), name.rangeOfCharacter(from: .controlCharacters) == nil else {
            call.reject("Invalid SSH key name")
            return
        }
        sshKeyQueue.async {
            do {
                let key = try SecureEnclaveKeys.create(name: name)
                call.resolve(["key": key.payload])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
    @objc public func sshKeyDelete(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), SecureEnclaveKeys.isValidID(id) else {
            call.reject("Invalid SSH key ID")
            return
        }
        sshKeyQueue.async {
            do {
                try SecureEnclaveKeys.delete(id: id)
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
    @objc public func sshKeySign(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), SecureEnclaveKeys.isValidID(id) else {
            call.reject("Invalid SSH key ID")
            return
        }
        guard let encoded = call.getString("dataBase64"), let data = Data(base64Encoded: encoded),
            !data.isEmpty, data.count <= 256 * 1024
        else {
            call.reject("Invalid data to sign")
            return
        }
        let prompt = (call.getString("prompt") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        sshSignQueue.async {
            do {
                let signature = try SecureEnclaveKeys.sign(
                    id: id, data: data, prompt: prompt.isEmpty ? "Sign SSH request" : prompt)
                call.resolve(["signatureDerBase64": signature.base64EncodedString()])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
}

private struct EventPayload: @unchecked Sendable {
    let data: [String: Any]
}

private struct SSHKeyError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

/// The public half and the name of a key. The private half stays in the Secure Enclave.
private struct SSHKeyRecord: Codable {
    let id: String
    let name: String
    let publicKeyPointBase64: String
    /// Unix time in milliseconds.
    let createdAt: Int
    var payload: [String: Any] {
        [
            "id": id, "name": name, "publicKeyPointBase64": publicKeyPointBase64,
            "backing": "secure-enclave", "createdAt": createdAt,
        ]
    }
}

/// P-256 keys made in the Secure Enclave, which asks for the user's presence before every signature.
private enum SecureEnclaveKeys {
    static var isAvailable: Bool {
        #if targetEnvironment(simulator)
            return false
        #else
            return SecureEnclave.isAvailable
        #endif
    }

    static func isValidID(_ id: String) -> Bool {
        id.range(of: "\\A[A-Za-z0-9_-]{1,64}\\z", options: .regularExpression) != nil
    }

    // MARK: Records

    private static var recordsQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "app.clowdy.mobile.ssh-keys.meta", kSecAttrAccount as String: "keys",
        ]
    }

    private static func records() throws -> [SSHKeyRecord] {
        var query = recordsQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return [] }
        // A failed read must not look like an empty list, or the next write would drop every key.
        guard status == errSecSuccess, let data = item as? Data,
            let records = try? JSONDecoder().decode([SSHKeyRecord].self, from: data)
        else { throw SSHKeyError("Couldn't read SSH keys (\(status))") }
        return records
    }

    private static func save(_ records: [SSHKeyRecord]) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: try JSONEncoder().encode(records),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(recordsQuery as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(recordsQuery.merging(attributes) { _, new in new } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw SSHKeyError("Couldn't save SSH keys (\(status))") }
    }

    // MARK: Private keys

    private static func tag(_ id: String) -> Data { Data("app.clowdy.mobile.ssh-key.\(id)".utf8) }

    private static func keyQuery(_ id: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassKey,
            kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrApplicationTag as String: tag(id),
        ]
    }

    /// Looks at attributes only, with prompts forbidden, so a list never asks for Face ID.
    private static func exists(_ id: String) -> Bool {
        let context = LAContext()
        context.interactionNotAllowed = true
        var query = keyQuery(id)
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecUseAuthenticationContext as String] = context
        var item: CFTypeRef?
        // A locked phone answers with another error, and the key is still there.
        return SecItemCopyMatching(query as CFDictionary, &item) != errSecItemNotFound
    }

    // MARK: Operations

    static func list() throws -> [SSHKeyRecord] { try records().filter { exists($0.id) } }

    static func create(name: String) throws -> SSHKeyRecord {
        guard isAvailable else { throw SSHKeyError("This device has no Secure Enclave") }
        guard LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else {
            throw SSHKeyError("Set a passcode to create an SSH key")
        }
        var saved = try records()
        let id = UUID().uuidString.lowercased()
        var failure: Unmanaged<CFError>?
        guard
            let access = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &failure)
        else { throw message(failure, fallback: "Couldn't create the SSH key") }
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: tag(id),
                kSecAttrAccessControl as String: access,
            ] as [String: Any],
        ]
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &failure) else {
            throw message(failure, fallback: "Couldn't create the SSH key")
        }
        do {
            guard let publicKey = SecKeyCopyPublicKey(key),
                let point = SecKeyCopyExternalRepresentation(publicKey, &failure) as Data?,
                point.count == 65, point.first == 4
            else { throw message(failure, fallback: "Couldn't read the public key") }
            let record = SSHKeyRecord(
                id: id, name: name, publicKeyPointBase64: point.base64EncodedString(),
                createdAt: Int(Date().timeIntervalSince1970 * 1000))
            saved.append(record)
            try save(saved)
            return record
        } catch {
            // A key without a record could never be listed or deleted.
            SecItemDelete(keyQuery(id) as CFDictionary)
            throw error
        }
    }

    static func delete(id: String) throws {
        let status = SecItemDelete(keyQuery(id) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw SSHKeyError("Couldn't delete the SSH key (\(status))")
        }
        let saved = try records()
        let kept = saved.filter { $0.id != id }
        if kept.count != saved.count { try save(kept) }
    }

    /// Blocks until the user answers the prompt. A new context each time keeps one approval from covering two requests.
    static func sign(id: String, data: Data, prompt: String) throws -> Data {
        let context = LAContext()
        context.localizedReason = prompt
        var query = keyQuery(id)
        query[kSecReturnRef as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecUseAuthenticationContext as String] = context
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecUserCanceled { throw SSHKeyError("Cancelled") }
        if status == errSecItemNotFound { throw SSHKeyError("This SSH key is no longer on this device") }
        guard status == errSecSuccess, let item, CFGetTypeID(item) == SecKeyGetTypeID() else {
            throw SSHKeyError("Couldn't read the SSH key (\(status))")
        }
        let key = item as! SecKey
        var failure: Unmanaged<CFError>?
        guard
            let signature = SecKeyCreateSignature(
                key, .ecdsaSignatureMessageX962SHA256, data as CFData, &failure) as Data?
        else { throw message(failure, fallback: "Couldn't sign the SSH request") }
        return signature
    }

    private static func message(_ failure: Unmanaged<CFError>?, fallback: String) -> SSHKeyError {
        guard let error = failure?.takeRetainedValue() else { return SSHKeyError(fallback) }
        let failed = error as Error as NSError
        return SSHKeyError(isCancellation(failed) ? "Cancelled" : failed.localizedDescription)
    }

    /// The system dismisses the prompt itself when the app leaves the screen, which ends the request the same way.
    private static func isCancellation(_ error: NSError) -> Bool {
        if error.domain == LAError.errorDomain {
            return [LAError.userCancel, .systemCancel, .appCancel].contains { $0.rawValue == error.code }
        }
        if error.domain == NSOSStatusErrorDomain, error.code == Int(errSecUserCanceled) { return true }
        guard let underlying = error.userInfo[NSUnderlyingErrorKey] as? NSError else { return false }
        return isCancellation(underlying)
    }
}

private final class NativeHTTP: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    weak var plugin: ClowdyNativePlugin?
    let id: String
    let call: CAPPluginCall
    let streaming: Bool
    let follow: Bool
    private var session: URLSession!
    private var task: URLSessionDataTask!
    private var response: HTTPURLResponse?
    private var body = Data()
    private var resolved = false
    private var refusedRedirect = false
    init(plugin: ClowdyNativePlugin, id: String, call: CAPPluginCall, streaming: Bool, follow: Bool) {
        self.plugin = plugin
        self.id = id
        self.call = call
        self.streaming = streaming
        self.follow = follow
    }
    func prepare(_ request: URLRequest) {
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.timeoutIntervalForRequest = request.timeoutInterval
        // SSE can remain open through long-running clone/sync operations.
        config.timeoutIntervalForResource =
            (call.getInt("timeoutMs") ?? (streaming ? 0 : 60_000)) == 0
            ? 0 : request.timeoutInterval
        session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
        task = session.dataTask(with: request)
    }
    func start() { task.resume() }
    func cancel() { task.cancel() }
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        if !follow { refusedRedirect = true }
        // Never forward credentials to another origin, even when follow was requested.
        if follow, let source = task.currentRequest?.url, let target = request.url,
            source.scheme == target.scheme, source.host == target.host, source.port == target.port
        {
            completionHandler(request)
        } else {
            refusedRedirect = true
            completionHandler(nil)
        }
    }
    private func metadata(_ response: HTTPURLResponse) -> [String: Any] {
        var headers: [String: String] = [:]
        for (key, value) in response.allHeaderFields { headers[String(describing: key)] = String(describing: value) }
        return [
            "status": response.statusCode,
            "statusText": HTTPURLResponse.localizedString(forStatusCode: response.statusCode), "headers": headers,
        ]
    }
    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        guard let response = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            return
        }
        self.response = response
        if streaming {
            resolved = true
            call.resolve(metadata(response))
        }
        completionHandler(.allow)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if streaming {
            plugin?.emit(
                "httpStreamChunk", data: ["requestId": id, "chunkBase64": data.base64EncodedString()])
        } else {
            body.append(data)
        }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer {
            plugin?.removeRequest(id, transfer: self)
            session.finishTasksAndInvalidate()
        }
        if streaming {
            if !resolved { call.reject(error?.localizedDescription ?? "No HTTP response") }
            var event: [String: Any] = ["requestId": id]
            if let error = error as NSError?, error.code != NSURLErrorCancelled {
                event["error"] = error.localizedDescription
            }
            plugin?.emit("httpStreamEnd", data: event)
        } else if let error {
            call.reject(error.localizedDescription)
        } else if let response {
            var result = metadata(response)
            result["bodyBase64"] = body.base64EncodedString()
            result["redirected"] =
                refusedRedirect
                || (300..<400).contains(response.statusCode) && response.value(forHTTPHeaderField: "Location") != nil
                || task.currentRequest?.url != task.originalRequest?.url
            call.resolve(result)
        } else {
            call.reject("No HTTP response")
        }
    }
}

private final class NativeSocket: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    weak var plugin: ClowdyNativePlugin?
    let id: String
    private let queue = DispatchQueue(label: "app.clowdy.mobile.websocket")
    private var session: URLSession!
    private var task: URLSessionWebSocketTask!
    private var closed = false
    private var opened = false
    private var pendingBytes = 0
    private var sends: [(URLSessionWebSocketTask.Message, Int)] = []
    private var sending = false
    private var pendingClose: (code: Int, reason: String)?
    private var closeSent = false
    init(plugin: ClowdyNativePlugin, id: String, request: URLRequest) {
        self.plugin = plugin
        self.id = id
        super.init()
        let delegateQueue = OperationQueue()
        delegateQueue.maxConcurrentOperationCount = 1
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        session = URLSession(configuration: config, delegate: self, delegateQueue: delegateQueue)
        task = session.webSocketTask(with: request)
    }
    func start() { queue.async { if !self.closed { self.task.resume() } } }
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) { completionHandler(nil) }
    func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?
    ) {
        queue.async {
            guard !self.closed else { return }
            self.opened = true
            self.plugin?.emit("wsOpen", data: ["socketId": self.id, "protocol": `protocol` ?? ""])
            self.receive()
        }
    }
    private func receive() {
        task.receive { result in
            self.queue.async {
                guard !self.closed else { return }
                switch result {
                case .success(let message):
                    switch message {
                    case .string(let text):
                        self.plugin?.emit(
                            "wsMessage", data: ["socketId": self.id, "data": text, "isBinary": false])
                    case .data(let data):
                        self.plugin?.emit(
                            "wsMessage",
                            data: ["socketId": self.id, "data": data.base64EncodedString(), "isBinary": true])
                    @unknown default: break
                    }
                    self.receive()
                case .failure(let error):
                    // Local close can end receive before the close handshake completes.
                    // The task delegate (or bounded fallback) owns termination in that case.
                    if self.closeSent { return }
                    // A close frame can complete receive before didCloseWith is delivered.
                    if self.task.closeCode != .invalid {
                        self.finish(
                            code: self.task.closeCode.rawValue,
                            reason: String(data: self.task.closeReason ?? Data(), encoding: .utf8) ?? "", clean: true)
                    } else {
                        self.fail(error)
                    }
                }
            }
        }
    }
    func send(_ call: CAPPluginCall) {
        queue.async {
            guard self.opened && !self.closed && self.pendingClose == nil, let value = call.getString("data") else {
                call.reject("WebSocket is not open")
                return
            }
            let message: URLSessionWebSocketTask.Message
            let size: Int
            if call.getBool("isBinary") ?? false {
                guard let data = Data(base64Encoded: value) else {
                    call.reject("Invalid base64 frame")
                    return
                }
                message = .data(data)
                size = data.count
            } else {
                message = .string(value)
                size = value.utf8.count
            }
            self.pendingBytes += size
            self.sends.append((message, size))
            call.resolve(["bufferedAmount": self.pendingBytes])
            self.drain()
        }
    }
    private func drain() {
        guard !closed && !sending else { return }
        guard !sends.isEmpty else {
            if let pendingClose { sendClose(code: pendingClose.code, reason: pendingClose.reason) }
            return
        }
        sending = true
        let (message, size) = sends.removeFirst()
        task.send(message) { error in
            self.queue.async {
                guard !self.closed else { return }
                self.sending = false
                self.pendingBytes -= size
                self.plugin?.emit(
                    "wsBuffered", data: ["socketId": self.id, "bufferedAmount": self.pendingBytes])
                if let error { self.fail(error) } else { self.drain() }
            }
        }
    }
    private func fail(_ error: Error) {
        guard !closed else { return }
        plugin?.emit("wsError", data: ["socketId": id, "message": error.localizedDescription])
        finish(code: 1006, reason: "", clean: false)
    }
    private func finish(code: Int, reason: String, clean: Bool) {
        guard !closed else { return }
        closed = true
        sends.removeAll()
        pendingBytes = 0
        plugin?.emit("wsBuffered", data: ["socketId": id, "bufferedAmount": 0])
        plugin?.emit("wsClose", data: ["socketId": id, "code": code, "reason": reason, "wasClean": clean])
        plugin?.removeSocket(id, socket: self)
        session.invalidateAndCancel()
    }
    func close(code: Int, reason: String) {
        queue.async {
            guard !self.closed && self.pendingClose == nil else { return }
            self.pendingClose = (code, reason)
            if !self.opened {
                self.task.cancel(
                    with: URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure,
                    reason: Data(reason.utf8))
                self.finish(code: code, reason: reason, clean: true)
                return
            }
            // Preserve accepted frames and their ordering before sending the close frame.
            self.drain()
        }
    }
    private func sendClose(code: Int, reason: String) {
        guard !closed && !closeSent else { return }
        closeSent = true
        task.cancel(
            with: URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure,
            reason: Data(reason.utf8))
        // Do not invalidate the session until its close callback confirms completion.
        DispatchQueue.global().asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self else { return }
            self.queue.async {
                if !self.closed { self.finish(code: 1006, reason: "", clean: false) }
            }
        }
    }
    func urlSession(
        _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
    ) {
        queue.async {
            self.finish(
                code: closeCode.rawValue, reason: String(data: reason ?? Data(), encoding: .utf8) ?? "", clean: true)
        }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        queue.async {
            if let error { self.fail(error) } else if !self.closed { self.finish(code: 1000, reason: "", clean: true) }
        }
    }
}
