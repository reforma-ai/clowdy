package app.clowdy.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.BitmapFactory;
import android.os.Build;
import android.os.Bundle;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

/** One presentation for remote pushes and activity received by the running app. */
public final class StatusNotifications {
    private StatusNotifications() {}

    public static int icon(String kind) {
        switch (kind) {
            case "completion": return R.drawable.ic_status_finished;
            case "attention": return R.drawable.ic_status_attention;
            case "failure": return R.drawable.ic_status_failed;
            case "reply": return R.drawable.ic_status_replied;
            default: return 0;
        }
    }

    public static void show(Context context, String title, String body, String kind, String space,
                            boolean sound, String tag, int id, Intent tap, Bundle extras) {
        int icon = icon(kind);
        if (icon == 0 || !NotificationManagerCompat.from(context).areNotificationsEnabled()) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;

        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel audible = new NotificationChannel("chat-activity",
            context.getString(R.string.chat_activity), NotificationManager.IMPORTANCE_HIGH);
        audible.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        NotificationChannel silent = new NotificationChannel("chat-activity-silent",
            context.getString(R.string.chat_activity_silent), NotificationManager.IMPORTANCE_LOW);
        silent.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        silent.setSound(null, null);
        silent.enableVibration(false);
        // Creating an existing channel preserves the person's sound and importance choices.
        manager.createNotificationChannel(audible);
        manager.createNotificationChannel(silent);

        PendingIntent content = PendingIntent.getActivity(context, id, tap,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context,
            sound ? "chat-activity" : "chat-activity-silent")
            .setSmallIcon(R.drawable.ic_stat_clowdy)
            .setLargeIcon(BitmapFactory.decodeResource(context.getResources(), icon))
            .setContentTitle(title)
            .setContentText(body)
            .setSubText(space == null || space.isEmpty() ? null : space)
            .setContentIntent(content)
            .setAutoCancel(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .addExtras(extras);
        try {
            manager.notify(tag, id, builder.build());
        } catch (SecurityException ignored) {
            // Permission can be revoked between the check and the notification manager call.
        }
    }
}
