package app.clowdy.mobile;

import org.junit.Test;
import static org.junit.Assert.*;

public class StatusNotificationsTest {
    @Test public void localReplayMatchesVisibleVersionedPushWithSameEventId() {
        assertTrue(StatusNotificationDedup.isDuplicateLocalShow(
            "machine-1", 42, "completion", "cmp_1",
            "machine-1", "completion", "cmp_1"
        ));
    }

    @Test public void localReplayDoesNotSuppressLaterCompletionMissingIdOrOtherMachine() {
        assertFalse(StatusNotificationDedup.isDuplicateLocalShow(
            "machine-1", 42, "completion", "cmp_1",
            "machine-1", "completion", "cmp_2"
        ));
        assertFalse(StatusNotificationDedup.isDuplicateLocalShow(
            "machine-1", 42, "completion", "cmp_1",
            "machine-1", "attention", "cmp_1"
        ));
        assertFalse(StatusNotificationDedup.isDuplicateLocalShow(
            "machine-1", 42, "completion", "cmp_1",
            "machine-2", "completion", "cmp_1"
        ));
        assertFalse(StatusNotificationDedup.isDuplicateLocalShow(
            "machine-1", 0, "completion", "cmp_1",
            "machine-1", "completion", "cmp_1"
        ));
        assertFalse(StatusNotificationDedup.isDuplicateLocalShow(
            "machine-1", 42, "completion", null,
            "machine-1", "completion", null
        ));
    }

    @Test public void versionedPushSilentlyUpgradesOnlyMatchingLocalEvent() {
        assertTrue(StatusNotificationDedup.isSilentPushUpgrade(
            "machine-1", 0, "completion", "cmp_1",
            "machine-1", "completion", "cmp_1"
        ));
        assertFalse(StatusNotificationDedup.isSilentPushUpgrade(
            "machine-1", 0, "completion", "cmp_1",
            "machine-1", "completion", "cmp_2"
        ));
        assertFalse(StatusNotificationDedup.isSilentPushUpgrade(
            "machine-1", 42, "completion", "cmp_1",
            "machine-1", "completion", "cmp_1"
        ));
        assertFalse(StatusNotificationDedup.isSilentPushUpgrade(
            "machine-1", 0, "completion", null,
            "machine-1", "completion", null
        ));
    }

    @Test public void mapsStatusKindsToDesktopDotTonesAndDrawables() {
        assertEquals("warning", StatusNotifications.dotTone("completion"));
        assertEquals("warning", StatusNotifications.dotTone("reply"));
        assertEquals("accent", StatusNotifications.dotTone("attention"));
        assertEquals("accent", StatusNotifications.dotTone("ssh-approval"));
        assertEquals("danger", StatusNotifications.dotTone("failure"));
        assertNull(StatusNotifications.dotTone("unknown"));
        assertNull(StatusNotifications.dotTone(null));

        assertEquals(R.drawable.ic_status_dot_warning, StatusNotifications.dot("completion"));
        assertEquals(R.drawable.ic_status_dot_warning, StatusNotifications.dot("reply"));
        assertEquals(R.drawable.ic_status_dot_accent, StatusNotifications.dot("attention"));
        assertEquals(R.drawable.ic_status_dot_accent, StatusNotifications.dot("ssh-approval"));
        assertEquals(R.drawable.ic_status_dot_danger, StatusNotifications.dot("failure"));
        assertEquals(0, StatusNotifications.dot("unknown"));
        assertEquals(0, StatusNotifications.dot(null));

        assertEquals(R.color.status_warning, StatusNotifications.dotColorRes("completion"));
        assertEquals(R.color.status_warning, StatusNotifications.dotColorRes("reply"));
        assertEquals(R.color.status_accent, StatusNotifications.dotColorRes("attention"));
        assertEquals(R.color.status_accent, StatusNotifications.dotColorRes("ssh-approval"));
        assertEquals(R.color.status_danger, StatusNotifications.dotColorRes("failure"));
        assertEquals(0, StatusNotifications.dotColorRes("unknown"));
        assertEquals(0, StatusNotifications.dotColorRes(null));
    }

    @Test public void createsStablePerChatConversationShortcutIds() {
        String id = StatusNotifications.conversationShortcutId("m1", "cht_1");
        assertTrue(id.startsWith("chat:"));
        assertEquals(69, id.length());
        assertEquals(id, StatusNotifications.conversationShortcutId("m1", "cht_1"));
        assertNotEquals(id, StatusNotifications.conversationShortcutId("m2", "cht_1"));
        assertNotEquals(id, StatusNotifications.conversationShortcutId("m1", "cht_2"));
    }

    @Test public void sshApprovalStaysOutOfTheUnreadLedger() {
        assertFalse(StatusNotifications.isChatActivity("ssh-approval"));
        for (String kind : new String[] {"completion", "reply", "attention", "failure"})
            assertTrue(StatusNotifications.isChatActivity(kind));
    }
}
