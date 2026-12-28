import { Button } from '@clowdy/components/Button';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { AddTab, Tab, TabStrip } from '@clowdy/components/TabStrip';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { CursorClick } from '@clowdy/icons/14';
import { useCallback, useEffect, useRef, useState } from 'react';

import { TransportError } from '../../daemon/transport';
import { useWorkspaceBinding } from '../../stores/WorkspaceBinding';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { BrowserFavicon } from './BrowserFavicon';
import styles from './BrowserTab.module.css';
import HostedBrowserPage from './HostedBrowserPage';
import { onHostedBrowserLink } from './hostedBrowserLinks';

import type { DesktopTab, DeviceBrowserTabs, HostedBrowserTarget, ProjectId } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Transport } from '../../daemon/transport';
import type { Place } from '../sidePanel/currentPlace';

/** A single lost answer is no reason to say anything: the next one comes in two seconds. */
const FAILURES_TO_SHOW = 3;
/** How many times viewing that broke off is taken up again before the user has to ask for it. */
const MAX_RESUMES = 3;
/** Viewing that lasted this long works, so its loss is a new one. */
const STEADY_MS = 10_000;

interface Props {
    transport: Transport;
    projectId: ProjectId;
    deviceName: string;
    place?: Place;
    fallback: ReactNode;
    savedTarget?: HostedBrowserTarget;
    clearSavedTarget?: () => void;
}

/** Mounted only while Browser is on show. Selection belongs to this viewer, independently of the app. */
export default function DeviceBrowserTabsPage({
    transport,
    projectId,
    deviceName,
    place,
    fallback,
    savedTarget,
    clearSavedTarget,
}: Props) {
    const binding = useWorkspaceBinding();
    const mutation = useRef(0);
    const [retry, setRetry] = useState(0);
    const [listing, setListing] = useState<DeviceBrowserTabs>();
    const [selected, setSelected] = useState<string | null | undefined>();
    const [target, setTarget] = useState<HostedBrowserTarget & { startUrl?: string }>();
    const [error, setError] = useState<string>();
    const [readError, setReadError] = useState<string>();
    const [pending, setPending] = useState(false);
    const previousTabs = useRef<DesktopTab[]>([]);
    const currentListing = useRef(listing);
    currentListing.current = listing;
    const selection = useRef(selected);
    selection.current = selected;
    const operation = useRef(0);
    /** Where to go once the tab is on show again: the address was entered after the viewing had ended. */
    const nextUrl = useRef<string | undefined>(undefined);
    /** Viewing of a tab that broke off, and how many times in a row it was taken up again. */
    const loss = useRef<{ tabId?: string | null; resumes: number; lost: boolean; url?: string }>({
        resumes: 0,
        lost: false,
    });
    /** The next answer of the device takes the viewing up again. */
    const [waiting, setWaiting] = useState(false);
    const openedSession = useRef<HostedBrowserTarget | undefined>(undefined);
    const alive = useRef(true);
    const opening = useRef(false);
    const release = useCallback(
        (sessionId: string) => {
            void transport.hostedBrowser?.(projectId, { action: 'close', sessionId }).catch(() => undefined);
        },
        [transport, projectId]
    );

    const resume = useCallback(() => {
        loss.current.resumes++;
        nextUrl.current = loss.current.url;
        setRetry(value => value + 1);
    }, []);
    const onLost = useCallback(
        (shownMs: number, url?: string) => {
            const current = loss.current;
            if (shownMs >= STEADY_MS) current.resumes = 0;
            current.lost = true;
            current.url = url;
            if (current.resumes >= MAX_RESUMES) return false;
            if (!current.resumes && !document.hidden && !opening.current) resume();
            else setWaiting(true);
            return true;
        },
        [resume]
    );

    useEffect(() => {
        alive.current = true;
        const abort = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        let failures = 0;
        const read = async () => {
            if (document.hidden) return;
            const version = mutation.current;
            try {
                const next = await transport.getDeviceBrowserTabs!(projectId, abort.signal);
                if (abort.signal.aborted || version !== mutation.current) return;
                if (loss.current.lost && next.state === 'open') {
                    // The device was away, so what failed meanwhile says nothing about now.
                    if (failures) loss.current.resumes = 0;
                    // Another tab may be about to take its place: a new one, or a neighbor of one that is gone.
                    const listed = next.tabs.some(tab => tab.tabId === loss.current.tabId);
                    if (listed && !opening.current && loss.current.resumes < MAX_RESUMES) resume();
                }
                failures = 0;
                setListing(next);
                setReadError(undefined);
                if (next.state !== 'open') {
                    setSelected(undefined);
                    previousTabs.current = [];
                } else {
                    const current = selection.current;
                    if (current === undefined)
                        setSelected(next.tabs.find(tab => tab.selected)?.tabId ?? next.tabs[0]?.tabId ?? null);
                    else if (current !== null && !next.tabs.some(tab => tab.tabId === current)) {
                        const index = Math.max(
                            0,
                            previousTabs.current.findIndex(tab => tab.tabId === current)
                        );
                        setSelected(next.tabs[Math.min(index, next.tabs.length - 1)]?.tabId ?? null);
                    }
                    previousTabs.current = next.tabs;
                }
            } catch (cause) {
                if (abort.signal.aborted) return;
                if (++failures >= FAILURES_TO_SHOW || !currentListing.current) setReadError(failureMessage(cause));
            }
        };
        let reading = false;
        const poll = async () => {
            if (abort.signal.aborted || reading) return;
            reading = true;
            await read();
            reading = false;
            if (!abort.signal.aborted) timer = setTimeout(poll, 2000);
        };
        void poll();
        const visible = () => {
            if (!document.hidden) {
                clearTimeout(timer);
                void poll();
            }
        };
        document.addEventListener('visibilitychange', visible);
        return () => {
            alive.current = false;
            operation.current++;
            abort.abort();
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', visible);
        };
    }, [transport, projectId, resume]);

    const tabs = listing?.state === 'open' ? listing.tabs : [];
    const tab = tabs.find(tab => tab.tabId === selected);
    const attachable = !!tab?.url;
    const shownTarget = target?.tabId === selected ? target : undefined;
    const reattach = useCallback((url?: string) => {
        loss.current.resumes = 0;
        nextUrl.current = url;
        setRetry(value => value + 1);
    }, []);
    useEffect(() => {
        const attempt = ++operation.current;
        const startUrl = nextUrl.current;
        nextUrl.current = undefined;
        if (loss.current.tabId !== selected) loss.current = { tabId: selected, resumes: 0, lost: false };
        loss.current.lost = false;
        setWaiting(false);
        setError(undefined);
        setTarget(undefined);
        setPending(false);
        if (!selected || !attachable) return;
        const opened = openedSession.current?.tabId === selected ? openedSession.current : undefined;
        openedSession.current = undefined;
        const sessionId = opened?.sessionId ?? crypto.randomUUID();
        const abort = new AbortController();
        if (opened) setTarget(opened);
        else {
            setPending(true);
            void transport.deviceBrowserTab!(
                projectId,
                { action: 'attach', sessionId, tabId: selected },
                abort.signal
            ).then(
                () => {
                    if (abort.signal.aborted || attempt !== operation.current) {
                        release(sessionId);
                        return;
                    }
                    setTarget({ sessionId, tabId: selected, url: tab!.url!, startUrl });
                    setPending(false);
                },
                cause => {
                    if (abort.signal.aborted || attempt !== operation.current) return;
                    setPending(false);
                    // A refusal of what the user asked for is said at once.
                    if (!loss.current.resumes) loss.current.resumes = MAX_RESUMES;
                    if (!onLost(0, startUrl)) setError(failureMessage(cause));
                }
            );
        }
        return () => {
            abort.abort();
            release(sessionId);
        };
    }, [transport, projectId, selected, attachable, release, retry, onLost]);

    const open = useCallback(
        async (url: string) => {
            if (pending || opening.current) return;
            opening.current = true;
            setError(undefined);
            const attempt = ++operation.current;
            const sessionId = crypto.randomUUID();
            setPending(true);
            try {
                const reply = await transport.deviceBrowserTab!(projectId, { action: 'open', sessionId, url });
                if (!alive.current || attempt !== operation.current) {
                    release(sessionId);
                    return;
                }
                if (!reply.tabId) throw new Error('Missing tab');
                mutation.current++;
                openedSession.current = { sessionId, tabId: reply.tabId, url };
                const opened: DesktopTab = { tabId: reply.tabId, url, selected: false, controlled: false };
                const current = currentListing.current;
                const nextTabs = [
                    ...(current?.state === 'open' ? current.tabs.filter(tab => tab.tabId !== opened.tabId) : []),
                    opened,
                ];
                previousTabs.current = nextTabs;
                setListing({ state: 'open', tabs: nextTabs });
                setSelected(reply.tabId);
                clearSavedTarget?.();
            } catch (cause) {
                release(sessionId);
                if (alive.current && attempt === operation.current) setError(failureMessage(cause));
            } finally {
                opening.current = false;
                if (alive.current && attempt === operation.current) setPending(false);
            }
        },
        [transport, projectId, pending, release, clearSavedTarget]
    );

    const close = async (tabId: string) => {
        try {
            const reply = await transport.deviceBrowserTab!(projectId, { action: 'close', tabId });
            mutation.current++;
            if (!alive.current) return;
            if (reply.closed === false) {
                toast.info({ message: m.desktop_device_tabs_stay() });
                return;
            }
            if (currentListing.current?.state !== 'open') return;
            if (reply.closed !== true) throw new Error('Missing close result');
            const currentTabs = currentListing.current.tabs;
            const remaining = currentTabs.filter(tab => tab.tabId !== tabId);
            previousTabs.current = remaining;
            setListing({ state: 'open', tabs: remaining });
            if (selection.current === tabId)
                setSelected(
                    remaining[
                        Math.min(
                            currentTabs.findIndex(tab => tab.tabId === tabId),
                            remaining.length - 1
                        )
                    ]?.tabId ?? null
                );
        } catch (cause) {
            if (alive.current) toast.error({ message: failureMessage(cause) });
        }
    };

    useEffect(() => {
        if (listing?.state !== 'open' || pending || !binding) return;
        return onHostedBrowserLink(binding, url => void open(url));
    }, [listing?.state, pending, binding, open]);

    if (listing?.state === 'none') return fallback;
    const strip = (
        <TabStrip
            aria-label={m.desktop_connections_browser_tabs()}
            end={
                <div className={styles.close}>
                    <ClosePanelButton />
                </div>
            }
            afterTabs={
                listing?.state === 'open' && (
                    <AddTab
                        label={m.desktop_connections_new_tab()}
                        showLabel={!tabs.length}
                        active={selected === null}
                        onPress={() => {
                            operation.current++;
                            setPending(false);
                            setSelected(null);
                        }}
                    />
                )
            }
        >
            {tabs.map(tab => (
                <Tab
                    key={tab.tabId}
                    label={tab.url ? tab.title || tab.url : m.desktop_device_tabs_local()}
                    active={selected === tab.tabId}
                    tooltip={tab.controlled ? m.desktop_connections_agent_working() : tab.url}
                    aria-description={tab.controlled ? m.desktop_connections_agent_working() : undefined}
                    icon={tab.controlled ? <CursorClick /> : <BrowserFavicon src={tab.favicon} />}
                    closeLabel={m.desktop_connections_close_v0({
                        v0: tab.title || tab.url || m.desktop_device_tabs_local(),
                    })}
                    onSelect={() => {
                        if (selection.current !== tab.tabId) operation.current++;
                        setSelected(tab.tabId);
                    }}
                    onClose={() => void close(tab.tabId)}
                />
            ))}
        </TabStrip>
    );
    if (!listing)
        return (
            <div className={styles.root}>
                {strip}
                {readError ? <PanelEmptyState label={readError} /> : <PanelLoadingState />}
            </div>
        );
    if (listing.state === 'closed')
        return (
            <div className={styles.root}>
                {strip}
                <PanelEmptyState title={m.desktop_device_tabs_closed()} description={deviceName} />
            </div>
        );
    if (tab && !tab.url)
        return (
            <div className={styles.root}>
                {strip}
                <PanelEmptyState
                    title={m.desktop_device_tabs_local()}
                    description={m.desktop_device_tabs_local_description()}
                />
            </div>
        );
    if (pending || waiting || (selected && !shownTarget && !error))
        return (
            <div className={styles.root}>
                {strip}
                {waiting && readError ? <PanelEmptyState label={readError} /> : <PanelLoadingState />}
            </div>
        );
    return (
        <HostedBrowserPage
            key={shownTarget?.sessionId ?? 'new'}
            transport={transport}
            projectId={projectId}
            deviceName={deviceName}
            place={place}
            target={shownTarget}
            deviceAttachment
            reattach={reattach}
            onLost={onLost}
            startUrl={shownTarget?.startUrl}
            tabStrip={strip}
            notice={
                <>
                    {readError && (
                        <div role="status" className={styles.message}>
                            <div>
                                <div>{m.desktop_device_tabs_stale()}</div>
                                <div>{readError}</div>
                            </div>
                        </div>
                    )}
                    {savedTarget && (
                        <div className={styles.message}>
                            <Button variant="bordered" onPress={() => void open(savedTarget.url)}>
                                {m.desktop_device_tabs_saved()}
                            </Button>
                        </div>
                    )}
                    {error && (
                        <div role="status" className={styles.message}>
                            {error}
                            <Button onPress={() => reattach()}>{m.desktop_retry()}</Button>
                        </div>
                    )}
                </>
            }
            openTab={shownTarget ? undefined : open}
        />
    );
}

function failureMessage(cause: unknown) {
    return cause instanceof TransportError ? cause.message : m.desktop_connections_couldn_t_load_this_page();
}
