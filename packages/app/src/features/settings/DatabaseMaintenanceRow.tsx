import { Button } from '@clowdy/components/Button';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Broom } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { useCallback, useEffect, useState } from 'react';

import { isUnknownRequest } from '../../daemon/transport';
import { useTargetTransport } from '../../stores/daemonScope';
import { settingReadError } from './settingReadError';

import type { DatabaseInfo, DatabaseSize } from '@clowdy/protocol';

/** Free space below this is not worth a mention. */
const MENTIONED_FREE_BYTES = 1_000_000;
/** The daemon measured about 5 s a GB in use on its real database (1.35 GB took 5.4 s, 3.5 GB took 21 s); a slower disk takes longer. */
const SECONDS_PER_GB = 6;

/** A size the way a person reads it: 1.4 GB, 520 MB, 12 KB. */
export function bytesText(bytes: number): string {
    if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(bytes < 1e10 ? 1 : 0)} GB`;
    if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
    if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} KB`;

    return `${bytes} B`;
}

const onDisk = (size: DatabaseSize) => size.fileBytes + size.walBytes;

/** Whole sentences get their full stop only when there are several: a single phrase is written without one. */
const sentences = (parts: string[]): string =>
    parts.length === 1 ? parts[0]! : parts.map(part => `${part}.`).join(' ');

/** How long the daemon will not answer, as the dialog tells it: about so many seconds, in steps of five. */
export function pauseSeconds(info: DatabaseInfo): number {
    return Math.max(5, Math.ceil(((info.usedBytes / 1e9) * SECONDS_PER_GB) / 5) * 5);
}

function descriptionOf(info: DatabaseInfo | undefined, failure: string | undefined): string {
    if (failure) return failure;
    if (!info) return m.desktop_settings_database_size_pending();

    const parts = [
        info.freeBytes >= MENTIONED_FREE_BYTES
            ? m.desktop_settings_database_size_free({ size: bytesText(onDisk(info)), free: bytesText(info.freeBytes) })
            : m.desktop_settings_database_size_disk({ size: bytesText(onDisk(info)) }),
    ];

    if (info.activeRuns > 0) parts.push(m.desktop_settings_database_wait_for_agents());
    else if (info.reclaims) parts.push(m.desktop_settings_database_auto_reclaim());
    else parts.push(m.desktop_settings_database_compact_desc());

    return sentences(parts);
}

/**
 * Settings > Devices, the row "Database" of the chosen device: how much disk the daemon's database takes (the file and its WAL, and the free pages in it) and the button that compacts it. Compacting
 * rewrites the file, so the daemon answers nothing for as long as it takes and agents must be idle: the button waits for them, the dialog says what to expect, and the daemon
 * refuses a start that is too late (agents began meanwhile, not enough disk) with its own reason. It is a row only: `MachinesPage` puts it among the device settings.
 */
export function DatabaseMaintenanceRow() {
    const transport = useTargetTransport();
    const [info, setInfo] = useState<DatabaseInfo>();
    const [failure, setFailure] = useState<string>();
    /** The device is too old to know the request, so reading again would not help. */
    const [unsupported, setUnsupported] = useState(false);
    const [busy, setBusy] = useState(false);

    const read = useCallback(async (): Promise<DatabaseInfo | undefined> => {
        try {
            const next = await transport.getDatabaseInfo();

            setInfo(next);
            setFailure(undefined);

            return next;
        } catch (error) {
            setFailure(settingReadError(error, m.desktop_settings_database_size_failed()));
            setUnsupported(isUnknownRequest(error));

            return undefined;
        }
    }, [transport]);

    useEffect(() => {
        void read();
    }, [read]);

    async function compact() {
        setBusy(true);

        const progress = toast.progress({
            title: m.desktop_settings_database_compacting(),
            icon: Broom,
            total: 1,
            initialValue: null,
            format: () => m.desktop_settings_database_unavailable(),
        });

        try {
            const result = await transport.compactDatabase();

            toast.success({
                title: m.desktop_settings_database_compacted(),
                message: m.desktop_settings_database_compact_result({
                    before: bytesText(onDisk(result.before)),
                    after: bytesText(onDisk(result.after)),
                    seconds: Math.max(1, Math.round(result.durationMs / 1000)),
                }),
            });
        } catch (error) {
            toast.error({ title: m.desktop_settings_database_compact_failed(), message: errorMessage(error) });
        } finally {
            progress.close();
            setBusy(false);
            void read();
        }
    }

    /** Reads the size again first, so that the dialog speaks of the database as it is now and not of what the page found when it opened. */
    async function ask() {
        setBusy(true);

        const fresh = await read();

        setBusy(false);

        if (!fresh) {
            toast.error({
                title: m.desktop_settings_database_size_failed(),
                message: m.desktop_settings_database_try_again(),
            });

            return;
        }

        if (fresh.activeRuns > 0) return;

        openConfirmModal({
            title: m.desktop_settings_database_confirm(),
            message: m.desktop_settings_database_confirm_desc({ seconds: pauseSeconds(fresh) }),
            confirmLabel: m.desktop_settings_database_compact(),
            confirmColor: 'contrast',
            onConfirm: () => void compact(),
        });
    }

    return (
        <SettingsLayout.Row
            searchId="machines.database"
            title={m.desktop_settings_extra_database()}
            description={descriptionOf(info, failure)}
        >
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                isDisabled={(!info && !failure) || unsupported || busy || (info?.activeRuns ?? 0) > 0}
                aria-busy={busy || undefined}
                onPress={() => void ask()}
            >
                {m.desktop_settings_database_compact()}
            </Button>
        </SettingsLayout.Row>
    );
}
