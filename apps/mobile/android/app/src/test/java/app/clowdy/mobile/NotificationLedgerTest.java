package app.clowdy.mobile;

import org.junit.Test;
import static org.junit.Assert.*;

public class NotificationLedgerTest {
    private static final long NOW = 1_000_000_000L;

    @Test public void foregroundRemoteReceiptLeavesRevisionForExactlyOneLocalPresentation() {
        NotificationLedger ledger = new NotificationLedger();
        assertFalse(ledger.acceptShow("machine", "chat", 20, NOW, NOW, false));
        assertTrue(ledger.acceptShow("machine", "chat", 20, 0, NOW, true));
        assertFalse(ledger.acceptShow("machine", "chat", 20, 0, NOW, true));
    }

    @Test public void removalWinsAgainstDelayedAndEqualShows() {
        NotificationLedger ledger = new NotificationLedger();
        assertTrue(ledger.acceptRemoval("machine", "chat", 20, NOW));
        assertFalse(ledger.acceptShow("machine", "chat", 19, NOW, NOW));
        assertFalse(ledger.acceptShow("machine", "chat", 20, NOW, NOW));
        assertTrue(ledger.acceptShow("machine", "chat", 21, NOW, NOW));
    }

    @Test public void lateRemovalDoesNotRemoveNewerShow() {
        NotificationLedger ledger = new NotificationLedger();
        assertTrue(ledger.acceptShow("machine", "chat", 30, NOW, NOW));
        assertFalse(ledger.acceptRemoval("machine", "chat", 29, NOW));
        assertTrue(ledger.acceptRemoval("machine", "chat", 30, NOW));
        assertFalse(ledger.acceptShow("machine", "chat", 30, NOW, NOW));
    }

    @Test public void openingBeforeDeliverySuppressesSameQuestionAfterProcessRestart() {
        NotificationLedger ledger = new NotificationLedger();
        assertTrue(ledger.acceptRemoval("machine", "question-chat", 100, NOW));
        NotificationLedger restarted = NotificationLedger.restore(ledger.encode(), NOW + 1);
        assertFalse(restarted.acceptShow("machine", "question-chat", 99, NOW, NOW + 1));
        assertTrue(restarted.acceptShow("machine", "question-chat", 101, NOW + 2, NOW + 2));
    }

    @Test public void daemonCursorsAreIndependent() {
        NotificationLedger ledger = new NotificationLedger();
        assertTrue(ledger.acceptRemoval("first", "chat", 1000, NOW));
        assertTrue(ledger.acceptShow("second", "chat", 2, NOW, NOW));
        assertFalse(ledger.acceptShow("first", "chat", 999, NOW, NOW));
    }

    private NotificationLedger fullMachine() {
        NotificationLedger ledger = new NotificationLedger();
        ledger.acceptRemoval("other", "keep", 1, NOW);
        for (int i = 1; i <= NotificationLedger.MAX_ENTRIES_PER_MACHINE + 1; i++)
            ledger.acceptRemoval("busy", "chat-" + i, i, NOW);
        return ledger;
    }

    @Test public void capacityEvictionPrefersAnExtraShowAndRequestsResync() {
        NotificationLedger ledger = NotificationLedger.restore(fullMachine().encode(), NOW + 1);
        assertTrue(ledger.acceptShow("busy", "chat-1", 1, NOW, NOW + 1));
        assertFalse(ledger.acceptShow("other", "keep", 1, NOW, NOW + 1));
        assertTrue(ledger.acceptShow("other", "fresh", 1, NOW, NOW + 1));
        assertTrue(ledger.takeSyncNeeded());
        assertFalse(ledger.takeSyncNeeded());
        assertTrue(ledger.acceptShow("busy", "new", 5000, NOW, NOW + 1));
    }

    @Test public void machineNamespacesAreBoundedAndExpire() {
        NotificationLedger ledger = new NotificationLedger();
        for (int i = 0; i < NotificationLedger.MAX_MACHINES; i++)
            ledger.acceptRemoval("machine-" + i, "chat", 1, NOW);
        assertTrue(ledger.acceptShow("overflow", "chat", 1, NOW, NOW));
        assertTrue(ledger.takeSyncNeeded());
        NotificationLedger nextDay = NotificationLedger.restore(ledger.encode(), NOW + 25 * 60 * 60 * 1000L);
        assertTrue(nextDay.acceptShow("overflow", "chat", 1, 0, NOW + 25 * 60 * 60 * 1000L));
    }

    @Test public void unknownOlderShowsAreAllowedWhenNoHistoryProvesTheyAreStale() {
        NotificationLedger ledger = new NotificationLedger();
        assertTrue(ledger.acceptShow("machine", "chat", 1, NOW, NOW + 60 * 60 * 1000L + 1));
        assertTrue(ledger.acceptShow("machine", "chat", 2, NOW + 60 * 60 * 1000L, NOW + 60 * 60 * 1000L + 1));
    }
}
