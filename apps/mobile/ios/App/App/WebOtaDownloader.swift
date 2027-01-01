import Foundation

/// The release has no such file. For a manifest it means that the channel has nothing published yet.
struct WebOtaFileMissing: LocalizedError {
    let errorDescription: String? = "Couldn't download the update (404)"
}

/// Downloads one release file to disk, following redirects only between GitHub's own release hosts.
///
/// `download` blocks its caller until the transfer ends, so it runs on the plugin's own queue and never on main.
final class WebOtaDownloader: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private static let allowedHosts: Set<String> = [
        "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com",
    ]

    private let limit: Int
    private let destination: URL
    private let finished = DispatchSemaphore(value: 0)
    // Written on the session's serial delegate queue, and read by the caller only after `finished`.
    private var failure: Error?
    private var saved = false

    private init(limit: Int, destination: URL) {
        self.limit = limit
        self.destination = destination
    }

    static func isAllowed(_ url: URL?) -> Bool {
        guard let url, url.scheme?.lowercased() == "https", let host = url.host?.lowercased() else { return false }
        return allowedHosts.contains(host) && (url.port == nil || url.port == 443) && url.user == nil
            && url.password == nil
    }

    /// Saves `url` to `destination`. A body over `limit` bytes is refused while it arrives.
    static func download(_ url: URL, limit: Int, to destination: URL) throws {
        guard isAllowed(url) else { throw WebOtaError("The update address is not allowed") }
        let transfer = WebOtaDownloader(limit: limit, destination: destination)
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 15 * 60
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        let session = URLSession(configuration: config, delegate: transfer, delegateQueue: queue)
        session.downloadTask(with: url).resume()
        session.finishTasksAndInvalidate()
        transfer.finished.wait()
        if let failure = transfer.failure { throw failure }
        guard transfer.saved else { throw WebOtaError("Couldn't download the update") }
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        if Self.isAllowed(request.url) {
            completionHandler(request)
        } else {
            failure = WebOtaError("The update was redirected to another site")
            completionHandler(nil)
        }
    }

    func urlSession(
        _ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64
    ) {
        guard totalBytesWritten > Int64(limit) || totalBytesExpectedToWrite > Int64(limit) else { return }
        if failure == nil { failure = WebOtaError("The update is larger than expected") }
        downloadTask.cancel()
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard failure == nil else { return }
        guard let response = downloadTask.response as? HTTPURLResponse, response.statusCode == 200 else {
            let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
            failure = status == 404 ? WebOtaFileMissing() : WebOtaError("Couldn't download the update (\(status))")
            return
        }
        do {
            // The system deletes the temporary file as soon as this method returns.
            try FileManager.default.moveItem(at: location, to: destination)
            saved = true
        } catch {
            failure = error
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if failure == nil { failure = error }
        finished.signal()
    }
}
