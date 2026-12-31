package app.clowdy.mobile;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;

/** Durable per-daemon ordering. Contains identifiers and revisions, never notification text. */
public final class NotificationLedger {
    public static final int MAX_ENTRIES_PER_MACHINE = 2048;
    public static final int MAX_MACHINES = 32;
    private static final long RETENTION_MS = 24 * 60 * 60 * 1000L;
    private static final long MESSAGE_TTL_MS = 60 * 60 * 1000L;
    private final LinkedHashMap<String, Machine> machines = new LinkedHashMap<>();
    private boolean syncNeeded;

    private static final class Machine {
        final LinkedHashMap<String, Entry> chats = new LinkedHashMap<>();
        long retiredThrough;
        long updatedAt;
    }

    private static final class Entry {
        final long revision;
        final long updatedAt;

        Entry(long revision, long updatedAt) {
            this.revision = revision;
            this.updatedAt = updatedAt;
        }
    }

    private Machine machine(String machineId, long now) {
        if (machineId == null || machineId.isEmpty() || machineId.length() > 200)
            throw new IllegalArgumentException("Invalid notification source");
        expire(now);
        Machine machine = machines.get(machineId);
        if (machine == null) {
            if (machines.size() >= MAX_MACHINES) {
                syncNeeded = true;
                return null;
            }
            machine = new Machine();
            machines.put(machineId, machine);
        }
        return machine;
    }

    public long revision(String machineId, String chatId) {
        Machine machine = machines.get(machineId);
        Entry entry = machine == null ? null : machine.chats.get(chatId);
        return entry == null ? 0 : entry.revision;
    }

    public boolean acceptShow(String machineId, String chatId, long revision, long sentAt, long now) {
        return acceptShow(machineId, chatId, revision, sentAt, now, true);
    }

    public boolean acceptShow(String machineId, String chatId, long revision, long sentAt, long now, boolean display) {
        // A foreground remote receipt leaves presentation to the live event and must not consume its revision.
        if (!display) return false;
        if (revision <= 0 || (sentAt > 0 && now - sentAt > MESSAGE_TTL_MS)) return false;
        Machine machine = machine(machineId, now);
        if (machine == null || revision <= machine.retiredThrough || revision <= revision(machineId, chatId)) return false;
        remember(machine, chatId, revision, now);
        return true;
    }

    public boolean acceptRemoval(String machineId, String chatId, long revision, long now) {
        if (revision <= 0) return false;
        Machine machine = machine(machineId, now);
        if (machine == null || revision <= machine.retiredThrough || revision < revision(machineId, chatId)) return false;
        remember(machine, chatId, revision, now);
        return true;
    }

    private void remember(Machine machine, String chatId, long revision, long now) {
        if (chatId == null || chatId.isEmpty() || chatId.length() > 200)
            throw new IllegalArgumentException("Invalid notification target");
        machine.chats.remove(chatId);
        machine.chats.put(chatId, new Entry(revision, now));
        machine.updatedAt = now;
        while (machine.chats.size() > MAX_ENTRIES_PER_MACHINE) {
            String oldest = machine.chats.keySet().iterator().next();
            Entry removed = machine.chats.remove(oldest);
            // On overload, suppress older delayed shows from this daemon and request reconciliation.
            machine.retiredThrough = Math.max(machine.retiredThrough, removed.revision);
            syncNeeded = true;
        }
    }

    private void expire(long now) {
        machines.entrySet().removeIf(row -> now - row.getValue().updatedAt > RETENTION_MS);
        for (Machine machine : machines.values())
            machine.chats.entrySet().removeIf(row -> now - row.getValue().updatedAt > RETENTION_MS);
    }

    public void requestSync() {
        syncNeeded = true;
    }

    public boolean takeSyncNeeded() {
        boolean needed = syncNeeded;
        syncNeeded = false;
        return needed;
    }

    public String encode() {
        try {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            DataOutputStream data = new DataOutputStream(bytes);
            data.writeInt(1);
            data.writeBoolean(syncNeeded);
            data.writeInt(machines.size());
            for (Map.Entry<String, Machine> row : machines.entrySet()) {
                data.writeUTF(row.getKey());
                Machine machine = row.getValue();
                data.writeLong(machine.retiredThrough);
                data.writeLong(machine.updatedAt);
                data.writeInt(machine.chats.size());
                for (Map.Entry<String, Entry> chat : machine.chats.entrySet()) {
                    data.writeUTF(chat.getKey());
                    data.writeLong(chat.getValue().revision);
                    data.writeLong(chat.getValue().updatedAt);
                }
            }
            return Base64.getEncoder().encodeToString(bytes.toByteArray());
        } catch (IOException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    public static NotificationLedger restore(String encoded, long now) {
        NotificationLedger ledger = new NotificationLedger();
        if (encoded == null || encoded.length() > 40_000_000) return ledger;
        try {
            DataInputStream data = new DataInputStream(new ByteArrayInputStream(Base64.getDecoder().decode(encoded)));
            if (data.readInt() != 1) return ledger;
            ledger.syncNeeded = data.readBoolean();
            int count = data.readInt();
            if (count < 0 || count > MAX_MACHINES) return new NotificationLedger();
            for (int i = 0; i < count; i++) {
                String id = data.readUTF();
                Machine machine = ledger.machine(id, now);
                machine.retiredThrough = data.readLong();
                long updatedAt = data.readLong();
                int chats = data.readInt();
                if (chats < 0 || chats > MAX_ENTRIES_PER_MACHINE) return new NotificationLedger();
                for (int j = 0; j < chats; j++) {
                    String chatId = data.readUTF();
                    ledger.remember(machine, chatId, data.readLong(), data.readLong());
                }
                machine.updatedAt = updatedAt;
            }
            ledger.expire(now);
            return ledger;
        } catch (IOException | IllegalArgumentException invalid) {
            return new NotificationLedger();
        }
    }
}
