package app.clowdy.mobile;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ClowdyNativePlugin.class);
        registerPlugin(ClowdyUpdatesPlugin.class);
        super.onCreate(savedInstanceState);
        Bridge bridge = getBridge();
        if (bridge != null) {
            // Match the web app's default type scale. WebView scales only text by the Android font setting.
            bridge.getWebView().getSettings().setTextZoom(100);
        }
        EdgeToEdge.enable(this);
    }
}
