import { Button } from '@clowdy/components/Button';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import { errorMessage } from '@clowdy/lib';
import { useCallback, useEffect, useState } from 'react';

import { useRootStore } from '../../stores';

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

function descriptionOf(info: DatabaseInfo | undefined, failed: boolean): string {
    if (failed) return "Couldn't read the size of the database";
    if (!info) return 'Reading the size of the database';

    const parts = [
        `Takes ${bytesText(onDisk(info))} on disk${info.freeBytes >= MENTIONED_FREE_BYTES ? `, ${bytesText(info.freeBytes)} of it unused` : ''}`,
    ];

    if (info.activeRuns > 0) parts.push('Compacting waits until the agents have finished');
    else if (info.reclaims) parts.push('Unused space is given back on its own');
    else parts.push('Compacting gives the unused space back and keeps the file small from then on');

    return sentences(parts);
}

/**
 * Settings > About > Maintenance > Database: how much disk the daemon's database takes (the file and its WAL, and the free pages in it) and the button that compacts it. Compacting
 * rewrites the file, so the daemon answers nothing for as long as it takes and agents must be idle: the button waits for them, the dialog says what to expect, and the daemon
 * refuses a start that is too late (agents began meanwhile, not enough disk) with its own reason. It is a row only: `AboutPage` puts it in the Maintenance card.
 */
export function DatabaseMaintenanceRow() {
    const { transport } = useRootStore();
    const [info, setInfo] = useState<DatabaseInfo>();
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState(false);

    const read = useCallback(async (): Promise<DatabaseInfo | undefined> => {
        try {
            const next = await transport.getDatabaseInfo();

            setInfo(next);
            setFailed(false);

            return next;
        } catch {
            setFailed(true);

            return undefined;
        }
    }, [transport]);

    useEffect(() => {
        let cancelled = false;

        void transport.getDatabaseInfo().then(
            next => {
                if (!cancelled) setInfo(next);
            },
            () => {
                if (!cancelled) setFailed(true);
            }
        );

        return () => {
            cancelled = true;
        };
    }, [transport]);

    async function compact() {
        setBusy(true);

        const progress = toast.progress({
            title: 'Compacting the database',
            total: 1,
            initialValue: null,
            format: () => 'Clowdy does not respond until it is over',
        });

        try {
            const result = await transport.compactDatabase();

            toast.success({
                title: 'Database compacted',
                message: `${bytesText(onDisk(result.before))} before, ${bytesText(onDisk(result.after))} after, in ${Math.max(1, Math.round(result.durationMs / 1000))} s`,
            });
        } catch (failure) {
            toast.error({ title: "Couldn't compact the database", message: errorMessage(failure) });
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
            toast.error({ title: "Couldn't read the size of the database", message: 'Try again in a moment' });

            return;
        }

        if (fresh.activeRuns > 0) return;

        openConfirmModal({
            title: 'Compact the database?',
            message: `Clowdy rewrites its database to give the unused space back. It stops responding while this runs, for about ${pauseSeconds(fresh)} seconds with a database of this size, and longer on a slow disk. Agents must be idle, and none can start until it is over. Your chats stay as they are.`,
            confirmLabel: 'Compact database',
            confirmColor: 'contrast',
            onConfirm: () => void compact(),
        });
    }

    return (
        <SettingsLayout.Row title="Database" description={descriptionOf(info, failed)}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                isDisabled={(!info && !failed) || busy || (info?.activeRuns ?? 0) > 0}
                aria-busy={busy || undefined}
                onPress={() => void ask()}
            >
                Compact database
            </Button>
        </SettingsLayout.Row>
    );
}
