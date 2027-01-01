package app.clowdy.mobile;

import android.os.Bundle;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import android.view.ViewGroup;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        WebOtaManager.prepareOnStartup(this, BuildConfig.CLOWDY_SHELL_VERSION, BuildConfig.VERSION_CODE);
        registerPlugin(ClowdyWebOtaPlugin.class);
        registerPlugin(ClowdyNativePlugin.class);
        registerPlugin(ClowdyUpdatesPlugin.class);
        super.onCreate(savedInstanceState);
        Bridge bridge = getBridge();
        if (bridge != null) {
            // Match the web app's default type scale. WebView scales only text by the Android font setting.
            bridge.getWebView().getSettings().setTextZoom(100);
            // API 26 crash hook also covers devices below WebViewRenderProcessClient's API 29 floor.
            bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
                @Override
                public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                    if (!WebOtaManager.onRendererGone(MainActivity.this, bridge.getServerBasePath())) {
                        return super.onRenderProcessGone(view, detail);
                    }
                    // A dead WebView cannot be reused. Recreate the Activity with the persisted fallback.
                    if (view.getParent() instanceof ViewGroup) {
                        ((ViewGroup) view.getParent()).removeView(view);
                    }
                    view.destroy();
                    recreate();
                    return true;
                }
            });
        }
        EdgeToEdge.enable(this);
    }
}
