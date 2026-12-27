import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { useRootStore } from '../../../stores';
import { projectsInfoOf } from '../../openWith/projectsInfoStore';
import { onFolderGitRefresh } from '../../openWith/useFolderGit';

import type { ProjectId, ProjectInfo } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

/** How often the page asks again while it is open: agents start and stop, and the folder or its remote may change outside Clowdy. */
const POLL_MS = 10_000;
const HEAD_POLL_MS = 60_000;
const EMPTY_INFO: ReadonlyMap<ProjectId, ProjectInfo> = new Map();

/**
 * What the daemon reads about each project (`getProjectsInfo`): asked when the page opens, when the list of projects changes and, unless `poll` is
 * off, every ten seconds while the window is visible. With `refreshOnFocus` it is asked again each time the window gets focus, for a page that does not poll but names what
 * changes while the app is in the background; with `reloadKey` it is asked again each time that value changes, for a page that knows of a change the daemon's answer must follow
 * (the first value is the page's opening, which reads anyway). A failed read keeps what was known, and `failed` says the last one did. With `enabled` off
 * nothing is read (a screen that needs the answer only sometimes).
 */
export function useProjectsInfo({
    enabled = true,
    poll = true,
    refreshOnFocus = false,
    only,
    reloadKey,
}: {
    enabled?: boolean;
    poll?: boolean;
    refreshOnFocus?: boolean;
    /** Reads one device alone, and keeps the branch names of its project fresh. Without it every device is read, and what this computer says of a project wins. */
    only?: { transport: Transport; projectId: ProjectId };
    reloadKey?: string;
} = {}): { info: ReadonlyMap<ProjectId, ProjectInfo>; failed: boolean } {
    const root = useRootStore();
    const onlyTransport = only?.transport;
    const refreshProjectId = only?.projectId;
    const [failed, setFailed] = useState(false);
    const failedRef = useRef(false);
    const latest = useRef(0);
    const sequence = useRef(0);
    const previousProject = useRef(refreshProjectId);
    const cachedSnapshot = useRef<ReadonlyMap<ProjectId, ProjectInfo>>(EMPTY_INFO);
    // A changed list (a project added, removed or renamed) makes what was read out of date.
    const { projects } = root;
    const enrolledKey =
        root.enrolled && root.enrolled.size > 0
            ? [...root.enrolled.values()]
                  .map(
                      peer =>
                          `${peer.daemonId}:${peer.phase}:${peer.projects.length}:${root.daemons.entryOf(peer.daemonId)?.status ?? ''}`
                  )
                  .join(',')
            : '';

    const sources = useMemo(() => {
        const list: Transport[] = [];
        const seen = new Set<Transport>();
        const addSource = (transport: Transport) => {
            if (seen.has(transport)) return;
            seen.add(transport);
            list.push(transport);
        };
        if (onlyTransport) {
            addSource(onlyTransport);
        } else {
            if (root.primarySession) addSource(root.transport);
            if (root.enrolled) {
                for (const peer of root.enrolled.values()) {
                    if (peer.phase !== 'ready') continue;
                    if (root.daemons.entryOf(peer.daemonId)?.status === 'connected') {
                        addSource(root.daemons.transportOf(peer.daemonId));
                    }
                }
            }
        }
        return list;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [root, onlyTransport, enrolledKey, projects]);

    const subscribe = useCallback(
        (listener: () => void) => {
            if (!enabled) return () => undefined;
            const stops = sources.map(transport => projectsInfoOf(transport).subscribe(listener));
            return () => {
                for (const stop of stops) stop();
            };
        },
        [enabled, sources]
    );

    const getSnapshot = useCallback((): ReadonlyMap<ProjectId, ProjectInfo> => {
        if (!enabled) return EMPTY_INFO;
        if (sources.length === 1) {
            const single = projectsInfoOf(sources[0]!).snapshotMap();
            cachedSnapshot.current = single;
            return single;
        }
        const next = new Map<ProjectId, ProjectInfo>();
        for (const transport of sources) {
            for (const [id, value] of projectsInfoOf(transport).snapshotMap()) {
                if (!next.has(id)) next.set(id, value);
            }
        }
        const known = cachedSnapshot.current;
        if (next.size === known.size && [...next].every(([id, value]) => known.get(id) === value)) {
            return known;
        }
        cachedSnapshot.current = next;
        return next;
    }, [enabled, sources]);

    const info = useSyncExternalStore(subscribe, getSnapshot);

    const reload = useCallback(() => {
        const request = ++sequence.current;
        latest.current = request;

        void Promise.all(sources.map(transport => projectsInfoOf(transport).refreshAll())).then(results => {
            if (request !== latest.current) return;
            const anyFailed = results.some(ok => !ok);
            if (failedRef.current !== anyFailed) {
                failedRef.current = anyFailed;
                setFailed(anyFailed);
            }
        });
    }, [sources]);

    const reloadProject = useCallback(
        (projectId: ProjectId) => {
            if (onlyTransport) void projectsInfoOf(onlyTransport).refreshProject(projectId);
        },
        [onlyTransport]
    );

    useEffect(() => {
        if (enabled) reload();
    }, [enabled, reload, projects, enrolledKey, reloadKey]);

    useEffect(() => {
        if (!enabled || !refreshOnFocus) return undefined;

        window.addEventListener('focus', reload);

        return () => window.removeEventListener('focus', reload);
    }, [enabled, refreshOnFocus, reload]);

    useEffect(() => {
        const timer =
            enabled && poll
                ? setInterval(() => {
                      if (!document.hidden) reload();
                  }, POLL_MS)
                : undefined;

        return () => {
            clearInterval(timer);
            // An answer that arrives after the page is gone must not set state.
            latest.current = ++sequence.current;
        };
    }, [enabled, poll, reload]);

    useEffect(() => {
        if (!enabled || !refreshProjectId) return undefined;

        const refresh = () => {
            if (!document.hidden) reloadProject(refreshProjectId);
        };
        if (previousProject.current !== refreshProjectId) refresh();
        previousProject.current = refreshProjectId;
        const stop = onFolderGitRefresh(projectId => {
            if (projectId === refreshProjectId) refresh();
        });
        const timer = setInterval(refresh, HEAD_POLL_MS);
        return () => {
            stop();
            clearInterval(timer);
        };
    }, [enabled, refreshProjectId, reloadProject]);

    return { info, failed };
}
