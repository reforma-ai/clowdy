package app.clowdy.mobile;

import android.app.ActivityManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import androidx.annotation.NonNull;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.capacitorjs.plugins.pushnotifications.PushNotificationsPlugin;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;

/** Keeps Capacitor's token/JavaScript delivery and draws only data pushes received out of sight. */
public class ClowdyMessagingService extends MessagingService {
    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        super.onMessageReceived(message);
        // Firebase presents legacy notification messages itself in the background.
        if (message.getNotification() != null || isAppActive()) return;
        Map<String, String> data = message.getData();
        String chatId = data.get("chatId");
        String projectId = data.get("projectId");
        String title = data.get("title");
        String body = data.get("body");
        String kind = data.get("kind");
        if (chatId == null || chatId.isEmpty() || projectId == null || projectId.isEmpty() ||
            title == null || body == null || kind == null || StatusNotifications.icon(kind) == 0) return;

        Intent tap = new Intent(this, MainActivity.class)
            .setAction(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP)
            // PendingIntent identity includes data, so even chat IDs with equal hash codes stay separate.
            .setData(new Uri.Builder().scheme("clowdy-notification").authority("chat").appendPath(chatId).build());
        Bundle extras = new Bundle();
        // Only routing metadata is copied into a tap. An incoming field cannot turn into an Intent option.
        extras.putString("projectId", projectId);
        extras.putString("chatId", chatId);
        if (data.get("machineId") != null) extras.putString("machineId", data.get("machineId"));
        tap.putExtras(extras);
        // Capacitor recognizes this extra for both cold-start and already-running activity taps.
        tap.putExtra("google.message_id", message.getMessageId() == null ? chatId : message.getMessageId());
        StatusNotifications.show(this, title, body, kind, data.get("space"),
            "true".equals(data.get("sound")), chatId, 0, tap, extras);
    }

    private boolean isAppActive() {
        if (PushNotificationsPlugin.staticBridge != null && PushNotificationsPlugin.staticBridge.getApp().isActive()) return true;
        ActivityManager.RunningAppProcessInfo process = new ActivityManager.RunningAppProcessInfo();
        ActivityManager.getMyMemoryState(process);
        return process.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND;
    }
}
