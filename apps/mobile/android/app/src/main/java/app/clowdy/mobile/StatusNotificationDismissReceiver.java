package app.clowdy.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Cleans up a conversation shortcut from the launcher when the user dismisses its notification. */
public final class StatusNotificationDismissReceiver extends BroadcastReceiver {
    static final String ACTION_DISMISS = "app.clowdy.mobile.ACTION_DISMISS_STATUS_NOTIFICATION";
    static final String EXTRA_SHORTCUT_ID = "shortcutId";
    static final String EXTRA_CHAT_ID = "chatId";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_DISMISS.equals(intent.getAction())) return;
        String shortcutId = intent.getStringExtra(EXTRA_SHORTCUT_ID);
        if (shortcutId == null || !shortcutId.startsWith(StatusNotifications.CONVERSATION_SHORTCUT_PREFIX)) return;
        StatusNotifications.removeConversationShortcut(context, shortcutId, intent.getStringExtra(EXTRA_CHAT_ID));
    }
}
