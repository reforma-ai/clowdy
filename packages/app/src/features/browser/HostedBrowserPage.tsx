import { Button } from '@clowdy/components/Button';
import { PanelEmptyState, PanelHeader, PanelLoadingState } from '@clowdy/components/Panel';
import { AddTab, Tab, TabStrip } from '@clowdy/components/TabStrip';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { HOSTED_BROWSER_AUTO_SIZE, HOSTED_BROWSER_NOT_INSTALLED, hostedBrowserViewportSchema } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';

import { browserAddress } from '../../bridge/browser';
import { TransportError } from '../../daemon/transport';
import { useWorkspaceBinding } from '../../stores/WorkspaceBinding';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { BrowserAddress } from './BrowserAddress';
import { BrowserFavicon } from './BrowserFavicon';
import { BrowserNavigationButtons } from './BrowserNavigationButtons';
import { BrowserRecentPages, BrowserServersCard } from './BrowserServers';
import startStyles from './BrowserServers.module.css';
import styles from './BrowserTab.module.css';
import { ViewportButton } from './BrowserViewport';
import { browserHistory, useRecentPages } from './browserHistory';
import { canSetUpHostedBrowser, HostedBrowserSetup } from './HostedBrowserSetup';
import { HostedBrowserSurface } from './HostedBrowserSurface';
import { onHostedBrowserLink } from './hostedBrowserLinks';
import { createHostedPollViewer } from './hostedPollViewer';
import { HostedStreamViewer, retainedHostedSession } from './hostedStreamViewer';
import { resolveRemoteBrowserFileAddress } from './resolveBrowserFileAddress';
import { StreamedDeviceChip } from './StreamedDeviceChip';

import type { HostedBrowserTarget, ProjectId } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Transport } from '../../daemon/transport';
import type { Place } from '../sidePanel/currentPlace';
import type { HostedSurface } from './HostedBrowserSurface';
import type { HostedPageCommand, HostedPageInfo, HostedViewer, HostedViewerEvents } from './hostedViewer';

function isBrowserMissing(error: unknown): boolean {
    if (!(error instanceof TransportError) || !error.details || typeof error.details !== 'object') return false;
    return 'reason' in error.details && error.details.reason === HOSTED_BROWSER_NOT_INSTALLED;
}

type PageProps = {
    transport: Transport;
    projectId: ProjectId;
    /** The device whose browser has the page, named in the address field. */
    deviceName?: string;
    place?: Place;
    target?: HostedBrowserTarget;
    onTargetClosed?: () => void;
    tabStrip?: ReactNode;
    /** Shown between the toolbar and the page. */
    notice?: ReactNode;
    deviceAttachment?: boolean;
    openTab?: (url: string) => void;
    /** Views the page again in a new session, and then goes to the address if there is one. */
    reattach?: (url?: string) => void;
    /**
     * Viewing broke off after it had shown the page for so long, before it went to the address if there is one.
     * True when it is taken up again without the user, who then sees no error.
     */
    onLost?: (shownMs: number, url?: string) => boolean;
    /** An address to go to as soon as the page is on show. */
    startUrl?: string;
};

/** Switching the transport replaces the whole viewer even when the device and worktree ids stay the same. */
export default function HostedBrowserPage(props: PageProps) {
    const request = props.transport.hostedBrowser;
    const { transport, projectId } = props;
    const scope = `${transport.hostedBrowserGeneration ?? 0}|${projectId}|${props.place?.folder.id ?? ''}|${props.place?.workspace?.id ?? ''}|${props.target?.sessionId ?? ''}`;
    const [source, setSource] = useState({ transport, projectId, request, scope, generation: 0 });
    if (
        source.transport !== props.transport ||
        source.projectId !== props.projectId ||
        source.request !== request ||
        source.scope !== scope
    ) {
        setSource({ transport, projectId, request, scope, generation: source.generation + 1 });
    }
    return (
        <HostedBrowserViewer
            key={source.generation}
            {...props}
            request={request}
            scope={scope}
            closePage={() =>
                props.onTargetClosed
                    ? props.onTargetClosed()
                    : setSource(current => ({ ...current, generation: current.generation + 1 }))
            }
        />
    );
}

function HostedBrowserViewer({
    transport,
    projectId,
    deviceName,
    place,
    request,
    closePage,
    scope,
    target,
    tabStrip,
    notice,
    deviceAttachment,
    openTab,
    reattach,
    onLost,
    startUrl,
}: PageProps & { request?: Transport['hostedBrowser']; closePage: () => void; scope: string }) {
    const viewer = useRef<HostedViewer | null>(null);
    const [shown, setShown] = useState<HostedViewer | null>(null);
    const surface = useRef<HostedSurface>(null);
    const streaming = transport.capabilities?.hostedBrowserStream === true && !!transport.openHostedBrowserStream;
    const addressInput = useRef<HTMLInputElement>(null);
    const pageArea = useRef<HTMLDivElement>(null);
    const areaRef = useRef(HOSTED_BROWSER_AUTO_SIZE);
    const [area, setArea] = useState(HOSTED_BROWSER_AUTO_SIZE);
    useEffect(() => {
        const element = pageArea.current;
        if (!streaming || !element || typeof ResizeObserver === 'undefined') return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const observer = new ResizeObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                const rect = element.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return;
                const size = {
                    width: Math.max(200, Math.min(3840, Math.round(rect.width))),
                    height: Math.max(200, Math.min(3840, Math.round(rect.height))),
                };
                areaRef.current = size;
                setArea(size);
                viewer.current?.resize?.(size);
            }, 80);
        });
        observer.observe(element);
        return () => {
            clearTimeout(timer);
            observer.disconnect();
        };
    }, [streaming]);
    const [requested, setRequested] = useState(
        () =>
            target?.url ?? (streaming && !deviceAttachment ? (retainedHostedSession(transport, scope)?.url ?? '') : '')
    );
    const [draft, setDraft] = useState<string | null>(null);
    const [page, setPage] = useState<HostedPageInfo | null>(null);
    // By the scope's generation: a newer one read here would replace the viewer while a page is opening and lose its answer.
    const history = browserHistory(transport, `hosted:${Number.parseInt(scope, 10)}:${projectId}`);
    const recent = useRecentPages(history);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [browserMissing, setBrowserMissing] = useState(false);
    const [toolbarUnavailable, setToolbarUnavailable] = useState(false);
    /** The page was opened again without the user asking, which happens once for each address they open. */
    const [reopened, setReopened] = useState(false);
    const address = draft ?? page?.url ?? requested;
    const pageUrl = page?.url ?? requested;
    const controls = toolbarUnavailable ? undefined : page?.controls;
    const tabLabel = URL.parse(pageUrl)?.host || pageUrl;
    const binding = useWorkspaceBinding();
    const uiProjectId = binding?.uiProjectId;
    const daemonId = binding?.isLocal === false && binding.nativeProjectId === projectId ? binding.daemonId : undefined;

    const failed = useRef(false);
    const start = useRef(startUrl);
    const fileNavSeq = useRef(0);

    useEffect(
        () => () => {
            fileNavSeq.current++;
        },
        [transport, projectId, place?.folder.id, place?.workspace?.id]
    );

    const load = useCallback((address: string) => {
        fileNavSeq.current++;
        setError(null);
        setBrowserMissing(false);
        setRequested(address);
        setPage(null);
        setLoading(true);
        viewer.current?.command({ action: 'open', url: address });
    }, []);

    const open = useCallback(
        (value: string) => {
            if (!viewer.current) return;
            const address = browserAddress(value);
            if (address?.startsWith('file:')) {
                const seq = ++fileNavSeq.current;
                void resolveRemoteBrowserFileAddress(address, { transport, projectId, place }).then(resolved => {
                    if (fileNavSeq.current !== seq) return;
                    if (resolved.ok) open(resolved.url);
                    else
                        toast.error({
                            message:
                                resolved.reason === 'unavailable'
                                    ? m.desktop_connections_couldn_t_open_the_file_in_the_browser()
                                    : m.desktop_connections_enter_a_valid_address(),
                        });
                });
                return;
            }
            fileNavSeq.current++;
            if (!address || !/^https?:\/\//.test(address) || address.length > 2048) {
                if (value.trim()) toast.error({ message: m.desktop_connections_enter_a_valid_address() });
                return;
            }
            if (openTab) {
                openTab(address);
                return;
            }
            if (failed.current && reattach) {
                reattach(address);
                return;
            }
            setDraft(null);
            setReopened(false);
            // Viewing can break off before the page is here, and the next one then goes to it.
            if (reattach) start.current = address;
            load(address);
            addressInput.current?.blur();
        },
        [load, openTab, place, projectId, reattach, transport]
    );

    const changePage = (action: HostedPageCommand) => {
        if (
            action.action === 'viewport' &&
            action.viewport &&
            !hostedBrowserViewportSchema.safeParse(action.viewport).success
        ) {
            toast.error({ message: m.desktop_connections_the_screenshot_is_too_large_try_a_smaller_viewport() });
            return;
        }
        setLoading(true);
        setRequested(pageUrl);
        if (action.action !== 'viewport') setDraft(null);
        viewer.current?.command(action);
    };

    useEffect(() => {
        if (!request) return;
        if (target && (!streaming || (!transport.capabilities.hostedBrowserTargets && !deviceAttachment))) {
            setError(m.desktop_connections_couldn_t_load_this_page());
            return;
        }
        let visitedUrl: string | undefined;
        let shownAt: number | undefined;
        const events: HostedViewerEvents = {
            onPage(page) {
                history.record({ url: page.url, title: '', favicon: page.favicon }, visitedUrl !== page.url);
                visitedUrl = page.url;
                shownAt ??= Date.now();
                start.current = undefined;
                setRequested(page.url);
                setPage(page);
                setLoading(false);
            },
            onSettled: () => setLoading(false),
            onError(error) {
                failed.current = true;
                if (onLost?.(shownAt === undefined ? 0 : Date.now() - shownAt, start.current)) return;
                setPage(null);
                setLoading(false);
                setBrowserMissing(isBrowserMissing(error) && canSetUpHostedBrowser(transport));
                setError(
                    error instanceof TransportError ? error.message : m.desktop_connections_couldn_t_load_this_page()
                );
            },
            onDisarm: () => surface.current?.disarm(),
            onToolbarUnavailable() {
                setLoading(false);
                setToolbarUnavailable(true);
                toast.error({ message: m.desktop_hosted_browser_update_required() });
            },
        };
        const current: HostedViewer = streaming
            ? new HostedStreamViewer({
                  transport,
                  projectId,
                  scope,
                  target,
                  deviceAttachment,
                  place: place && {
                      folderId: place.folder.id,
                      ...(place.workspace && { workspaceId: place.workspace.id }),
                  },
                  events,
              })
            : createHostedPollViewer((action, signal) => request.call(transport, projectId, action, signal), events);
        viewer.current = current;
        failed.current = false;
        setShown(current);
        current.resize?.(areaRef.current);
        if (start.current) load(start.current);
        const offLink =
            uiProjectId && daemonId && !deviceAttachment
                ? onHostedBrowserLink({ uiProjectId, daemonId, nativeProjectId: projectId }, open)
                : undefined;
        return () => {
            offLink?.();
            viewer.current = null;
            current.detach();
        };
    }, [
        projectId,
        request,
        transport,
        uiProjectId,
        daemonId,
        open,
        load,
        scope,
        streaming,
        history,
        target,
        deviceAttachment,
        onLost,
        place?.folder.id,
        place?.workspace?.id,
    ]);

    return (
        <div className={styles.root} data-browser-toast-anchor="">
            {tabStrip ?? (
                <TabStrip
                    aria-label={m.desktop_connections_browser_tabs()}
                    end={
                        <div className={styles.close}>
                            <ClosePanelButton />
                        </div>
                    }
                    afterTabs={
                        !requested && (
                            <AddTab
                                label={m.desktop_connections_new_tab()}
                                active
                                showLabel
                                onPress={() => addressInput.current?.focus()}
                            />
                        )
                    }
                >
                    {requested && (
                        <Tab
                            active
                            label={tabLabel}
                            tooltip={pageUrl}
                            icon={<BrowserFavicon src={loading ? undefined : page?.favicon} />}
                            closeLabel={m.desktop_connections_close_v0({ v0: tabLabel })}
                            onSelect={() => addressInput.current?.focus()}
                            onClose={() => {
                                viewer.current?.close();
                                closePage();
                            }}
                        />
                    )}
                </TabStrip>
            )}
            <div className={styles.toolbar}>
                <BrowserNavigationButtons
                    back={!loading && controls?.canGoBack ? () => changePage({ action: 'back' }) : undefined}
                    forward={!loading && controls?.canGoForward ? () => changePage({ action: 'forward' }) : undefined}
                    reload={
                        request && requested && !loading
                            ? () =>
                                  controls ? changePage({ action: 'reload' }) : reattach ? reattach() : open(pageUrl)
                            : undefined
                    }
                />
                <div className={styles.addressContainer}>
                    <BrowserAddress
                        variant="bordered"
                        size="sm"
                        recent={recent}
                        target={place ? { projectId, place } : false}
                        aria-label={m.desktop_connections_address_or_search()}
                        inputRef={addressInput}
                        placeholder={m.desktop_connections_search_or_enter_address()}
                        isDisabled={!request}
                        value={address}
                        onChange={setDraft}
                        onSubmit={open}
                    >
                        {deviceName && (
                            <StreamedDeviceChip
                                slot="suffix"
                                className={styles.controlBadge}
                                deviceName={deviceName}
                                daemonId={daemonId}
                            />
                        )}
                    </BrowserAddress>
                </div>
                <PanelHeader.Actions>
                    <ViewportButton
                        hasPage={!!controls && !loading}
                        viewport={page?.controls?.viewport ?? undefined}
                        area={streaming ? area : HOSTED_BROWSER_AUTO_SIZE}
                        send={({ viewport }) => changePage({ action: 'viewport', viewport })}
                    />
                </PanelHeader.Actions>
            </div>
            {notice}
            <div ref={pageArea} className={`${styles.page} ${styles.hostedPage}`}>
                {request &&
                    !requested &&
                    (place ? (
                        <BrowserServersCard
                            coversPage={false}
                            preview={{ projectId, place, open }}
                            recent={{ pages: recent, open }}
                        />
                    ) : recent.length ? (
                        <section className={startStyles.overlay} aria-label={m.desktop_connections_new_tab()}>
                            <BrowserRecentPages pages={recent} open={open} />
                        </section>
                    ) : (
                        <PanelEmptyState label={m.desktop_connections_enter_a_url_to_preview_your_app()} />
                    ))}
                {browserMissing && canSetUpHostedBrowser(transport) && (
                    <HostedBrowserSetup
                        transport={transport}
                        opensByItself={!reopened}
                        onInstalled={() => {
                            setReopened(true);
                            load(requested);
                        }}
                        onRetry={() => open(requested)}
                    />
                )}
                {(!request || (error && !browserMissing)) && (
                    <div className={styles.message} role="status">
                        {error ?? m.desktop_connections_couldn_t_open_a_browser_tab()}
                        {reattach && <Button onPress={() => reattach()}>{m.desktop_retry()}</Button>}
                    </div>
                )}
                {loading && !page && <PanelLoadingState />}
                {page && shown && (
                    <HostedBrowserSurface
                        ref={surface}
                        viewer={shown}
                        fitted={!!deviceAttachment || (streaming && !page.controls?.viewport)}
                        disabled={loading}
                    />
                )}
            </div>
        </div>
    );
}
