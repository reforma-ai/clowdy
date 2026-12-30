import Capacitor
import UIKit
import WebKit

final class CustomBridgeViewController: CAPBridgeViewController {
    private static let surface = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 36 / 255, green: 37 / 255, blue: 38 / 255, alpha: 1)
            : UIColor(red: 248 / 255, green: 247 / 255, blue: 245 / 255, alpha: 1)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        applySurface()

    }

    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(ClowdyNativePlugin())
        webView?.allowsBackForwardNavigationGestures = false
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
        webView?.scrollView.bounces = false
        webView?.isOpaque = false
        applySurface()
    }

    private func applySurface() {
        view.backgroundColor = Self.surface
        webView?.backgroundColor = Self.surface
        webView?.scrollView.backgroundColor = Self.surface
    }
}
