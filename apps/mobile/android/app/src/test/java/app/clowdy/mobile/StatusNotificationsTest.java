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
}
