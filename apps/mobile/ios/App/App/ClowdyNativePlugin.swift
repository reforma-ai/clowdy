@preconcurrency import Capacitor
import Foundation
import Security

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
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }
    private let lock = NSLock()
    private var requests: [String: NativeHTTP] = [:]
    private var sockets: [String: NativeSocket] = [:]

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
            plugin?.notifyListeners(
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
            plugin?.notifyListeners("httpStreamEnd", data: event)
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
            self.plugin?.notifyListeners("wsOpen", data: ["socketId": self.id, "protocol": `protocol` ?? ""])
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
                        self.plugin?.notifyListeners(
                            "wsMessage", data: ["socketId": self.id, "data": text, "isBinary": false])
                    case .data(let data):
                        self.plugin?.notifyListeners(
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
                self.plugin?.notifyListeners(
                    "wsBuffered", data: ["socketId": self.id, "bufferedAmount": self.pendingBytes])
                if let error { self.fail(error) } else { self.drain() }
            }
        }
    }
    private func fail(_ error: Error) {
        guard !closed else { return }
        plugin?.notifyListeners("wsError", data: ["socketId": id, "message": error.localizedDescription])
        finish(code: 1006, reason: "", clean: false)
    }
    private func finish(code: Int, reason: String, clean: Bool) {
        guard !closed else { return }
        closed = true
        sends.removeAll()
        pendingBytes = 0
        plugin?.notifyListeners("wsBuffered", data: ["socketId": id, "bufferedAmount": 0])
        plugin?.notifyListeners("wsClose", data: ["socketId": id, "code": code, "reason": reason, "wasClean": clean])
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
