import { isCiFinished } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { pullRequestCiOf, readPullRequestCi } from './pullRequestCi';

import type { CiRun, ProjectId } from '@clowdy/protocol';

/** How often CI that goes on is read while somebody looks at it. The device reads the site only when what it knows is old. */
export const CI_POLL_MS = 15_000;

/**
 * The CI of a pull request with its jobs, read while the caller is mounted: at once, when the device says it changed, and now and then while it goes on. What was read before shows at
 * once, and stays when a read fails. Call it from an observer.
 */
export function usePullRequestCi(
    projectId: ProjectId,
    url: string
): { run: CiRun | undefined; failed: boolean; refresh: () => Promise<void> } {
    const transport = usePlaceTransport();
    const store = pullRequestCiOf(transport);
    const revision = store.revisionOf(url);
    const run = store.runOf(url);
    // After a merge its runs are still to start.
    const goesOn = run !== undefined && (!isCiFinished(run.state) || run.settling === true);
    const [failed, setFailed] = useState(false);
    const latest = useRef(0);

    const refresh = useCallback(async () => {
        const request = ++latest.current;
        const revisionAtRead = store.revisionOf(url);

        try {
            const read = await readPullRequestCi(transport, projectId, url);

            if (request !== latest.current) return;

            store.remember(url, read, revisionAtRead);
            setFailed(false);
        } catch {
            if (request === latest.current) setFailed(true);
        }
    }, [transport, store, projectId, url]);

    // A new revision is the reason to read again.
    useEffect(() => {
        void refresh();
    }, [refresh, revision]);

    useEffect(() => {
        if (!goesOn) return;

        const timer = setInterval(() => {
            if (!document.hidden) void refresh();
        }, CI_POLL_MS);

        return () => clearInterval(timer);
    }, [goesOn, refresh]);

    // A read that ends after the popover closed changes nothing here.
    useEffect(
        () => () => {
            latest.current++;
        },
        []
    );

    return { run, failed, refresh };
}
