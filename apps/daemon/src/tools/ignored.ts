import { DEVICE_TOOL_IDS } from '@clowdy/protocol';

import type { Database } from 'bun:sqlite';
import type { DeviceToolId } from '@clowdy/protocol';

const IGNORED_KEY = 'ignoredDeviceTools';
const VALID_IDS = new Set<string>(DEVICE_TOOL_IDS);

/** Tools the user chose to ignore on this device, stored in `app_settings`. Damaged values read as empty. */
export function readIgnoredTools(db: Database): Set<DeviceToolId> {
    const raw = db
        .query<{ value: string }, [string]>('SELECT value FROM app_settings WHERE key = ?')
        .get(IGNORED_KEY)?.value;
    if (!raw) return new Set();

    try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return new Set();
        return new Set(parsed.filter((item): item is DeviceToolId => typeof item === 'string' && VALID_IDS.has(item)));
    } catch {
        return new Set();
    }
}

/** Updates whether `tool` is ignored on this device and returns the resulting ignored set. */
export function writeIgnoredTool(db: Database, tool: DeviceToolId, ignored: boolean): Set<DeviceToolId> {
    const current = readIgnoredTools(db);
    if (ignored) current.add(tool);
    else current.delete(tool);

    const sorted = [...current].sort();
    if (sorted.length === 0) {
        db.query('DELETE FROM app_settings WHERE key = ?').run(IGNORED_KEY);
    } else {
        db.query(
            'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ).run(IGNORED_KEY, JSON.stringify(sorted));
    }

    return current;
}
