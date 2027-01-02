package app.clowdy.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.widget.RemoteViews;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import androidx.core.content.ContextCompat;
import androidx.core.content.LocusIdCompat;
import androidx.core.content.pm.ShortcutInfoCompat;
import androidx.core.content.pm.ShortcutManagerCompat;
import androidx.core.graphics.drawable.IconCompat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** One presentation for remote pushes and activity received by the running app. */
public final class StatusNotifications {
    private static final String TAG = "StatusNotifications";
    static final String CONVERSATION_SHORTCUT_PREFIX = "chat:";
    /** Matches `ShortcutInfo.SHORTCUT_CATEGORY_CONVERSATION` (API 31+) without requiring an API guard. */
    static final String CONVERSATION_SHORTCUT_CATEGORY = "android.shortcut.conversation";
    /** A computer waits for the phone to approve an SSH signature. It belongs to no chat. */
    static final String SSH_APPROVAL = "ssh-approval";

    private StatusNotifications() {}

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("status-notifications", Context.MODE_PRIVATE);
    }

    private static NotificationLedger ledger(Context context) {
        return NotificationLedger.restore(preferences(context).getString("ledger", null), System.currentTimeMillis());
    }

    private static void save(Context context, NotificationLedger ledger) {
        preferences(context).edit().putString("ledger", ledger.encode()).commit();
    }

    public static synchronized void requestSync(Context context) {
        NotificationLedger ledger = ledger(context);
        ledger.requestSync();
        save(context, ledger);
    }

    public static synchronized boolean takeSyncNeeded(Context context) {
        NotificationLedger ledger = ledger(context);
        boolean needed = ledger.takeSyncNeeded();
        if (needed) save(context, ledger);
        return needed;
    }

    public static synchronized void remove(Context context, String machineId, List<String> chatIds, Long revision) {
        NotificationLedger ledger = ledger(context);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        Set<String> shortcutIds = new LinkedHashSet<>();
        for (String chatId : chatIds) {
            long cutoff = revision == null ? ledger.revision(machineId, chatId) : revision;
            if (revision != null && machineId != null &&
                !ledger.acceptRemoval(machineId, chatId, revision, System.currentTimeMillis())) continue;
            boolean keptNewer = false;
            List<String> cancelledSources = new ArrayList<>();
            for (android.service.notification.StatusBarNotification active : manager.getActiveNotifications()) {
                if (!chatId.equals(active.getTag())) continue;
                Bundle extras = active.getNotification().extras;
                String source = extras.getString("machineId");
                if (source != null && machineId != null && !source.equals(machineId)) continue;
                long shownRevision = extras.getLong("clowdy.revision", 0);
                if (revision != null && (shownRevision == 0 || shownRevision > revision)) {
                    keptNewer = true;
                    continue;
                }
                cutoff = Math.max(cutoff, shownRevision);
                manager.cancel(active.getTag(), active.getId());
                cancelledSources.add(source);
            }
            shortcutIds.addAll(shortcutIdsToRemove(machineId, chatId, cancelledSources, keptNewer));
            if (revision == null && machineId != null && cutoff > 0)
                ledger.acceptRemoval(machineId, chatId, cutoff, System.currentTimeMillis());
        }
        save(context, ledger);
        if (!shortcutIds.isEmpty()) {
            try {
                ShortcutManagerCompat.removeDynamicShortcuts(context, new ArrayList<>(shortcutIds));
            } catch (RuntimeException error) {
                Log.w(TAG, "Failed to remove conversation shortcuts", error);
            }
        }
    }

    /** Removes a dismissed conversation shortcut unless a newer notification for that chat is still active. */
    static synchronized void removeConversationShortcut(Context context, String shortcutId, String chatId) {
        if (shortcutId == null || !shortcutId.startsWith(CONVERSATION_SHORTCUT_PREFIX)) return;
        if (chatId != null && !chatId.isEmpty()) {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) {
                for (android.service.notification.StatusBarNotification active : manager.getActiveNotifications()) {
                    if (!chatId.equals(active.getTag())) continue;
                    String source = active.getNotification().extras.getString("machineId");
                    if (shortcutId.equals(conversationShortcutId(source, chatId))) return;
                }
            }
        }
        try {
            ShortcutManagerCompat.removeDynamicShortcuts(context, Collections.singletonList(shortcutId));
        } catch (RuntimeException error) {
            Log.w(TAG, "Failed to remove dismissed conversation shortcut", error);
        }
    }

    /** Clears all dynamic and cached conversation shortcuts (e.g. on sign-out so chat titles do not remain in the launcher). */
    public static synchronized void clearConversationShortcuts(Context context) {
        try {
            List<ShortcutInfoCompat> existing = ShortcutManagerCompat.getShortcuts(
                context,
                ShortcutManagerCompat.FLAG_MATCH_DYNAMIC | ShortcutManagerCompat.FLAG_MATCH_CACHED
            );
            List<String> chatShortcutIds = new ArrayList<>();
            for (ShortcutInfoCompat shortcut : existing) {
                String id = shortcut.getId();
                if (id.startsWith(CONVERSATION_SHORTCUT_PREFIX)) chatShortcutIds.add(id);
            }
            if (!chatShortcutIds.isEmpty()) {
                ShortcutManagerCompat.removeLongLivedShortcuts(context, chatShortcutIds);
                ShortcutManagerCompat.removeDynamicShortcuts(context, chatShortcutIds);
            }
        } catch (RuntimeException error) {
            Log.w(TAG, "Failed to clear conversation shortcuts", error);
        }
    }

    static List<String> shortcutIdsToRemove(
        String machineId,
        String chatId,
        List<String> cancelledSources,
        boolean keptNewer
    ) {
        Set<String> ids = new LinkedHashSet<>();
        if (cancelledSources != null) {
            for (String source : cancelledSources) {
                ids.add(conversationShortcutId(source, chatId));
            }
        }
        if (!keptNewer) ids.add(conversationShortcutId(machineId, chatId));
        return new ArrayList<>(ids);
    }

    public static String dotTone(String kind) {
        if (kind == null) return null;
        switch (kind) {
            case "completion":
            case "reply":
                return "warning";
            case "attention":
            case SSH_APPROVAL:
                return "accent";
            case "failure":
                return "danger";
            default:
                return null;
        }
    }

    /** Only chat activity takes part in the unread ledger, which orders shows and removals by revision. */
    static boolean isChatActivity(String kind) {
        return !SSH_APPROVAL.equals(kind);
    }

    /** MessagingStyle Person avatars were introduced in Android 9 (API 28); keep DecoratedCustomViewStyle below that so status dots still appear. */
    static boolean usesConversationStyle(String kind, int sdkInt) {
        return isChatActivity(kind) && sdkInt >= Build.VERSION_CODES.P;
    }

    public static int dot(String kind) {
        String tone = dotTone(kind);
        if (tone == null) return 0;
        switch (tone) {
            case "warning": return R.drawable.ic_status_dot_warning;
            case "accent": return R.drawable.ic_status_dot_accent;
            case "danger": return R.drawable.ic_status_dot_danger;
            default: return 0;
        }
    }

    public static int dotColorRes(String kind) {
        String tone = dotTone(kind);
        if (tone == null) return 0;
        switch (tone) {
            case "warning": return R.color.status_warning;
            case "accent": return R.color.status_accent;
            case "danger": return R.color.status_danger;
            default: return 0;
        }
    }

    static String conversationShortcutId(String machineId, String chatId) {
        return CONVERSATION_SHORTCUT_PREFIX + SpaceNotificationIcons.sha256Hex(SpaceNotificationIcons.cacheKey(machineId, chatId));
    }

    private static RemoteViews statusView(Context context, int layout, String title, String body, int dot) {
        RemoteViews views = new RemoteViews(context.getPackageName(), layout);
        views.setTextViewText(R.id.notification_title, title);
        views.setTextViewText(R.id.notification_body, body);
        views.setImageViewResource(R.id.notification_status_dot, dot);
        return views;
    }

    public static synchronized void show(Context context, String title, String body, String kind, String space,
                            boolean sound, String chatId, Intent tap, Bundle extras, String machineId,
                            Long revision, String eventId, long sentAt, boolean display) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        boolean silentUpgrade = false;
        if (revision != null && machineId != null) {
            // A visible notification can outlive retained history. Its own revision still protects it.
            for (android.service.notification.StatusBarNotification active : manager.getActiveNotifications()) {
                if (!chatId.equals(active.getTag())) continue;
                Bundle current = active.getNotification().extras;
                long shownRevision = current.getLong("clowdy.revision", 0);
                if (machineId.equals(current.getString("machineId")) && shownRevision >= revision) return;
                if (StatusNotificationDedup.isSilentPushUpgrade(
                    current.getString("machineId"),
                    shownRevision,
                    current.getString("clowdy.kind"),
                    current.getString("clowdy.eventId"),
                    machineId, kind, eventId
                )) silentUpgrade = true;
            }
            NotificationLedger ledger = ledger(context);
            boolean accepted = ledger.acceptShow(machineId, chatId, revision, sentAt, System.currentTimeMillis(), display);
            if (display) save(context, ledger);
            if (!accepted) return;
            extras.putLong("clowdy.revision", revision);
        } else if (display && machineId != null && eventId != null && !eventId.isEmpty()) {
            // Keep an already-visible versioned push intact when a foreground catch-up replays the same event.
            for (android.service.notification.StatusBarNotification active : manager.getActiveNotifications()) {
                if (!chatId.equals(active.getTag())) continue;
                Bundle current = active.getNotification().extras;
                if (StatusNotificationDedup.isDuplicateLocalShow(
                    current.getString("machineId"),
                    current.getLong("clowdy.revision", 0),
                    current.getString("clowdy.kind"),
                    current.getString("clowdy.eventId"),
                    machineId, kind, eventId
                )) return;
            }
        }
        // Old computers send no revision. Keep their repeated notifications working without ordering guarantees.
        if (!display) return;
        int dot = dot(kind);
        if (dot == 0 || !NotificationManagerCompat.from(context).areNotificationsEnabled()) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;

        NotificationChannel audible = new NotificationChannel("chat-activity",
            context.getString(R.string.chat_activity), NotificationManager.IMPORTANCE_HIGH);
        audible.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        NotificationChannel silent = new NotificationChannel("chat-activity-silent",
            context.getString(R.string.chat_activity_silent), NotificationManager.IMPORTANCE_LOW);
        silent.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        silent.setSound(null, null);
        silent.enableVibration(false);
        // JavaScript localizes existing channel names to the app language. Native delivery only fills missing channels.
        if (manager.getNotificationChannel(audible.getId()) == null) manager.createNotificationChannel(audible);
        if (manager.getNotificationChannel(silent.getId()) == null) manager.createNotificationChannel(silent);

        extras.putString("clowdy.kind", kind);
        if (eventId != null && !eventId.isEmpty()) extras.putString("clowdy.eventId", eventId);
        PendingIntent content = PendingIntent.getActivity(context, 0, tap,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context,
            sound ? "chat-activity" : "chat-activity-silent")
            .setSmallIcon(R.drawable.ic_stat_clowdy)
            .setContentTitle(title)
            .setContentText(body)
            .setSubText(space == null || space.isEmpty() ? null : space)
            .setContentIntent(content)
            .setAutoCancel(true)
            .setOnlyAlertOnce(silentUpgrade)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .addExtras(extras);

        long timestamp = sentAt > 0 ? sentAt : System.currentTimeMillis();
        if (isChatActivity(kind)) {
            builder
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setWhen(timestamp);
        }

        if (usesConversationStyle(kind, Build.VERSION.SDK_INT)) {
            String projectId = extras.getString("projectId");
            Bitmap baseAvatar = SpaceNotificationIcons.loadOrFallback(context, machineId, projectId, space);
            int dotColor = dotColorRes(kind);
            Bitmap avatar = dotColor != 0
                ? SpaceNotificationIcons.withStatusDot(baseAvatar, ContextCompat.getColor(context, dotColor))
                : baseAvatar;
            if (avatar != baseAvatar && !baseAvatar.isRecycled()) baseAvatar.recycle();
            IconCompat avatarIcon = IconCompat.createWithBitmap(avatar);
            String shortcutId = conversationShortcutId(machineId, chatId);
            String senderName = (title == null || title.isEmpty()) ? context.getString(R.string.app_name) : title;
            Person sender = new Person.Builder()
                .setName(senderName)
                .setKey(shortcutId)
                .setIcon(avatarIcon)
                .setImportant(true)
                .build();
            Person me = new Person.Builder()
                .setName(context.getString(R.string.app_name))
                .setKey("clowdy-self")
                .build();
            Intent shortcutIntent = new Intent(tap);
            if (shortcutIntent.getAction() == null) shortcutIntent.setAction(Intent.ACTION_VIEW);
            LocusIdCompat locusId = new LocusIdCompat(shortcutId);
            ShortcutInfoCompat shortcut = new ShortcutInfoCompat.Builder(context, shortcutId)
                .setShortLabel(senderName)
                .setIcon(avatarIcon)
                .setPerson(sender)
                .setIntent(shortcutIntent)
                .setLocusId(locusId)
                .setCategories(Collections.singleton(CONVERSATION_SHORTCUT_CATEGORY))
                .setLongLived(true)
                .build();
            try {
                ShortcutManagerCompat.pushDynamicShortcut(context, shortcut);
            } catch (RuntimeException error) {
                Log.w(TAG, "Failed to push conversation shortcut", error);
            }

            Intent dismiss = new Intent(context, StatusNotificationDismissReceiver.class)
                .setAction(StatusNotificationDismissReceiver.ACTION_DISMISS)
                .setData(new Uri.Builder().scheme("clowdy-notification").authority("dismiss").appendPath(shortcutId).build())
                .putExtra(StatusNotificationDismissReceiver.EXTRA_SHORTCUT_ID, shortcutId)
                .putExtra(StatusNotificationDismissReceiver.EXTRA_CHAT_ID, chatId);
            PendingIntent deleteIntent = PendingIntent.getBroadcast(context, 0, dismiss,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

            NotificationCompat.MessagingStyle style = new NotificationCompat.MessagingStyle(me)
                .setGroupConversation(false)
                .setConversationTitle(null)
                .addMessage(new NotificationCompat.MessagingStyle.Message(body, timestamp, sender));
            builder
                .setStyle(style)
                .setShortcutInfo(shortcut)
                .setDeleteIntent(deleteIntent);
        } else {
            RemoteViews collapsed = statusView(context, R.layout.notification_status_collapsed, title, body, dot);
            RemoteViews expanded = statusView(context, R.layout.notification_status_expanded, title, body, dot);
            builder
                .setStyle(new NotificationCompat.DecoratedCustomViewStyle())
                .setCustomContentView(collapsed)
                .setCustomBigContentView(expanded)
                .setCustomHeadsUpContentView(collapsed);
        }
        try {
            manager.notify(chatId, 0, builder.build());
        } catch (SecurityException ignored) {
            // Permission can be revoked between the check and the notification manager call.
        }
    }
}
