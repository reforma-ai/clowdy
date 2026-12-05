import Foundation
import CoreFoundation

/// JSON booleans bridge to NSNumber on macOS but are not input numbers.
func strictInputNumber(_ value: Any?) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let result = number.doubleValue
    return result.isFinite ? result : nil
}

func strictInputInteger(_ value: Any?) -> Int? {
    guard let number = strictInputNumber(value) else { return nil }
    return Int(exactly: number)
}

/// Complete a targeted input pair once, including when helper shutdown interrupts a held input.
enum PendingInput {
    private static let lock = NSLock()
    private static var release: (() -> Void)?
    private static var closing = false

    static func begin(_ down: () -> Bool, release up: @escaping () -> Void) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !closing, release == nil, down() else { return false }
        release = up
        return true
    }

    /// Move/update a held input while sharing the release lock with shutdown.
    static func update(_ body: () -> Void) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !closing, release != nil else { return false }
        body()
        return true
    }

    static func finish() {
        lock.lock()
        defer { lock.unlock() }
        let up = release
        release = nil
        up?()
    }

    static func shutdown() {
        lock.lock()
        defer { lock.unlock() }
        closing = true
        let up = release
        release = nil
        up?()
    }
}
