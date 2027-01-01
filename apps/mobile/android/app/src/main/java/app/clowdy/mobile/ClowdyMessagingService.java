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
import java.util.List;

/** Keeps Capacitor's token/JavaScript delivery and draws only data pushes received out of sight. */
public class ClowdyMessagingService extends MessagingService {
    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        super.onMessageReceived(message);
        // Firebase presents legacy notification messages itself in the background.
        if (message.getNotification() != null) return;
        Map<String, String> data = message.getData();
        String machineId = data.get("machineId");
        Long revision = StatusPushRemoval.revision(data.get("revision"));
        if ("remove".equals(data.get("operation"))) {
            List<String> chatIds = StatusPushRemoval.chatIds(data.get("chatIds"));
            if (machineId != null && !machineId.isEmpty() && machineId.length() <= 200 && revision != null && chatIds != null)
                StatusNotifications.remove(this, machineId, chatIds, revision);
            return;
        }
        if (data.get("operation") != null && !"show".equals(data.get("operation"))) return;
        if (data.containsKey("revision") &&
            (revision == null || machineId == null || machineId.isEmpty() || machineId.length() > 200)) return;
        String chatId = data.get("chatId");
        String projectId = data.get("projectId");
        String title = data.get("title");
        String body = data.get("body");
        String kind = data.get("kind");
        if (!StatusNotifications.isChatActivity(kind)) {
            // An approval request has no chat to open or mark as read. Opening the app is enough to answer it.
            chatId = StatusNotifications.SSH_APPROVAL;
            projectId = StatusNotifications.SSH_APPROVAL;
            revision = null;
        }
        if (chatId == null || chatId.isEmpty() || chatId.length() > 200 ||
            projectId == null || projectId.isEmpty() || projectId.length() > 200 ||
            title == null || body == null || kind == null || StatusNotifications.dot(kind) == 0) return;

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
        String eventId = data.get("eventId");
        if (eventId != null && (eventId.isEmpty() || eventId.length() > 200)) eventId = null;
        StatusNotifications.show(this, title, body, kind, data.get("space"),
            "true".equals(data.get("sound")), chatId, tap, extras, machineId, revision, eventId,
            message.getSentTime(), !isAppActive());
    }

    @Override
    public void onDeletedMessages() {
        super.onDeletedMessages();
        // JavaScript owns authenticated backend access. Reconcile on resume without dropping unread notifications.
        StatusNotifications.requestSync(this);
    }

    private boolean isAppActive() {
        if (PushNotificationsPlugin.staticBridge != null && PushNotificationsPlugin.staticBridge.getApp().isActive()) return true;
        ActivityManager.RunningAppProcessInfo process = new ActivityManager.RunningAppProcessInfo();
        ActivityManager.getMyMemoryState(process);
        return process.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND;
    }
}
