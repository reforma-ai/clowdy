package app.clowdy.mobile;

import java.util.Objects;

/** Correlates remote pushes and live local notifications by shared per-generation event identity. */
public final class StatusNotificationDedup {
    private StatusNotificationDedup() {}

    public static boolean isDuplicateLocalShow(String activeMachineId, long activeRevision, String activeKind,
                                               String activeEventId, String machineId, String kind, String eventId) {
        if (activeRevision <= 0 || machineId == null || machineId.isEmpty()) return false;
        if (eventId == null || eventId.isEmpty()) return false;
        return Objects.equals(activeMachineId, machineId)
            && Objects.equals(activeKind, kind)
            && Objects.equals(activeEventId, eventId);
    }

    public static boolean isSilentPushUpgrade(String activeMachineId, long activeRevision, String activeKind,
                                              String activeEventId, String machineId, String kind, String eventId) {
        if (activeRevision != 0 || machineId == null || machineId.isEmpty()) return false;
        if (eventId == null || eventId.isEmpty()) return false;
        return Objects.equals(activeMachineId, machineId)
            && Objects.equals(activeKind, kind)
            && Objects.equals(activeEventId, eventId);
    }
}
