package app.clowdy.mobile;

import java.util.List;
import java.util.stream.Collectors;
import java.util.stream.IntStream;
import org.junit.Test;
import static org.junit.Assert.*;

public class StatusPushRemovalTest {
    @Test public void batchRemovalTombstonesEveryChatBeforeItsDelayedShow() {
        List<String> ids = StatusPushRemoval.chatIds("[\"chat-a\", \"chat-b\"]");
        assertEquals(List.of("chat-a", "chat-b"), ids);
        NotificationLedger ledger = new NotificationLedger();
        for (String id : ids) ledger.acceptRemoval("machine", id, 20, 1000);
        NotificationLedger restored = NotificationLedger.restore(ledger.encode(), 1001);
        assertFalse(restored.acceptShow("machine", "chat-a", 19, 1000, 1001));
        assertFalse(restored.acceptShow("machine", "chat-b", 20, 1000, 1001));
        assertTrue(restored.acceptShow("machine", "chat-c", 1, 1000, 1001));
    }

    private String batch(int count) {
        return IntStream.range(0, count).mapToObj(i -> "\"chat-" + i + "\"").collect(Collectors.joining(",", "[", "]"));
    }

    @Test public void acceptsOneHundredAndRejectsOversizedBatch() {
        assertEquals(100, StatusPushRemoval.chatIds(batch(100)).size());
        assertNull(StatusPushRemoval.chatIds(batch(101)));
    }

    @Test public void acceptsMaximumLengthIdAndRejectsLongerId() {
        assertEquals(List.of("x".repeat(200)), StatusPushRemoval.chatIds("[\"" + "x".repeat(200) + "\"]"));
        assertNull(StatusPushRemoval.chatIds("[\"" + "x".repeat(201) + "\"]"));
    }

    @Test public void rejectsMalformedBatchWithoutPartialRemoval() {
        assertNull(StatusPushRemoval.chatIds("[\"valid\",null]"));
        assertNull(StatusPushRemoval.chatIds("[\"valid\",]"));
        assertNull(StatusPushRemoval.chatIds("[]"));
    }

    @Test public void acceptsOnlyPositiveSafeIntegerRevisions() {
        assertEquals(Long.valueOf(9_007_199_254_740_991L), StatusPushRemoval.revision("9007199254740991"));
        assertNull(StatusPushRemoval.revision("9007199254740992"));
        assertNull(StatusPushRemoval.revision("1.5"));
        assertNull(StatusPushRemoval.revision("0"));
        assertNull(StatusPushRemoval.revision(null));
    }
}
