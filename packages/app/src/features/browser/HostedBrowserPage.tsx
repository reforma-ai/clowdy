import { PanelEmptyState, PanelHeader, PanelLoadingState } from '@clowdy/components/Panel';
import { AddTab, Tab, TabStrip } from '@clowdy/components/TabStrip';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { HOSTED_BROWSER_AUTO_SIZE, HOSTED_BROWSER_NOT_INSTALLED, hostedBrowserViewportSchema } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';

import { browserAddress } from '../../bridge/browser';
import { isUnknownRequest, TransportError } from '../../daemon/transport';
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
import { onHostedBrowserLink } from './hostedBrowserLinks';
import { createHostedStreamViewer, retainedHostedSession } from './hostedStreamViewer';

import type { HostedBrowserReply, HostedBrowserRequest, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { Place } from '../sidePanel/currentPlace';

type Frame = NonNullable<HostedBrowserReply['frame']> & { src?: string; favicon?: string; revision?: number };
type PreviewRequest = NonNullable<Transport['hostedBrowser']>;
type PageAction = Exclude<HostedBrowserRequest['action'], 'close'>;
type Action = { [K in PageAction]: Omit<Extract<HostedBrowserRequest, { action: K }>, 'sessionId'> }[PageAction];
type PageChange = Exclude<Action, { action: 'click' | 'scroll' | 'frame' }>;

const FRAME_INTERVAL_MS = 350;

function isBrowserMissing(error: unknown): boolean {
    if (!(error instanceof TransportError) || !error.details || typeof error.details !== 'object') return false;
    return 'reason' in error.details && error.details.reason === HOSTED_BROWSER_NOT_INSTALLED;
}

function boundedScroll(delta: number): number {
    return Math.max(-1000, Math.min(1000, delta));
}

function changesPage(action: Action): action is PageChange {
    return action.action !== 'frame' && action.action !== 'click' && action.action !== 'scroll';
}

/** A single viewer sends one request at a time, with bounded ordered input while a frame is on its way. */
function createViewer(
    request: (action: HostedBrowserRequest, signal?: AbortSignal) => Promise<HostedBrowserReply>,
    showFrame: (frame: Frame) => void,
    showError: (error: unknown) => void,
    controlsUnavailable: () => void
) {
    const sessionId = crypto.randomUUID();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const queued: Action[] = [];
    let busy = false;
    let changing = false;
    let started = false;
    let viewing = false;
    let pageUrl: string | undefined;

    async function run(action: Action): Promise<void> {
        clearTimeout(timer);
        busy = true;
        changing = changesPage(action);
        started = true;
        try {
            const { frame } = await request({ ...action, sessionId }, controller.signal);
            if (frame && pageUrl !== undefined && frame.url !== pageUrl) {
                for (let i = queued.length - 1; i >= 0; i--) {
                    if (!changesPage(queued[i])) queued.splice(i, 1);
                }
            }
            if (frame) pageUrl = frame.url;
            viewing = true;
            if (frame && !controller.signal.aborted && !queued.some(changesPage)) showFrame(frame);
        } catch (error) {
            for (let i = queued.length - 1; i >= 0; i--) {
                if (!changesPage(queued[i])) queued.splice(i, 1);
            }
            // An older relay can refuse a toolbar command even when the device sends the new frame metadata.
            if (action.action !== 'open' && changesPage(action) && isUnknownRequest(error)) {
                if (!controller.signal.aborted) controlsUnavailable();
            } else {
                viewing = false;
                if (!controller.signal.aborted && queued[0]?.action !== 'open') {
                    queued.length = 0;
                    showError(error);
                }
            }
        } finally {
            busy = false;
            changing = false;
            if (!controller.signal.aborted) {
                const next = queued.shift();
                if (next) void run(next);
                else if (viewing) timer = setTimeout(() => void run({ action: 'frame' }), FRAME_INTERVAL_MS);
            }
        }
    }

    return {
        send(action: Action) {
            if (controller.signal.aborted || (changing && !changesPage(action))) return;
            if (!busy) void run(action);
            else if (changesPage(action)) {
                queued.length = 0;
                queued.push(action);
            } else if (!queued.some(changesPage)) {
                const last = queued.at(-1);
                if (last?.action === 'scroll' && action.action === 'scroll') {
                    queued[queued.length - 1] = { ...action, deltaY: boundedScroll(last.deltaY + action.deltaY) };
                } else if (queued.length < 32) queued.push(action);
            }
        },
        close() {
            if (controller.signal.aborted) return;
            controller.abort();
            queued.length = 0;
            clearTimeout(timer);
            if (started) void request({ action: 'close', sessionId }).catch(() => undefined);
        },
    };
}

function positionInFrame(image: HTMLImageElement, x: number, y: number) {
    // The remote viewport may have changed before the client decodes the replacement frame.
    if (image.currentSrc !== image.src) return;
    const bounds = image.getBoundingClientRect();
    let { left, top, width, height } = bounds;
    if (image.style.objectFit === 'contain' && image.naturalWidth && image.naturalHeight) {
        const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
        const fittedWidth = image.naturalWidth * scale;
        const fittedHeight = image.naturalHeight * scale;
        left += (width - fittedWidth) / 2;
        top += (height - fittedHeight) / 2;
        width = fittedWidth;
        height = fittedHeight;
    }
    if (!bounds.width || !bounds.height || x < bounds.left || y < bounds.top || x > bounds.right || y > bounds.bottom)
        return;
    if (!width || !height || x < left || y < top || x > left + width || y > top + height) return;
    return { x: (x - left) / width, y: (y - top) / height };
}

type PageProps = {
    transport: Transport;
    projectId: ProjectId;
    place?: Place;
    target?: import('@clowdy/protocol').HostedBrowserTarget;
    onTargetClosed?: () => void;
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
    place,
    request,
    closePage,
    scope,
    target,
}: PageProps & { request?: PreviewRequest; closePage: () => void; scope: string }) {
    const viewer = useRef<{
        send: (action: Action) => void;
        pointer?: (action: import('./hostedStreamViewer').HostedPointerAction) => boolean;
        keyboard?: (action: { action: 'type'; text: string } | { action: 'key'; key: string }) => boolean;
        close: () => void;
        detach?: () => void;
        resize?: (size: { width: number; height: number }) => void;
        rendered?: (src: string) => void;
        failed?: (error: unknown) => void;
    } | null>(null);
    const streaming = transport.capabilities?.hostedBrowserStream === true && !!transport.openHostedBrowserStream;
    const addressInput = useRef<HTMLInputElement>(null);
    const pageInput = useRef<HTMLTextAreaElement>(null);
    const frameImage = useRef<HTMLImageElement>(null);
    const composing = useRef(false);
    const keyboardArmed = useRef(false);
    const composed = useRef<string | undefined>(undefined);
    const [keyboardSupported, setKeyboardSupported] = useState(false);
    const [pointerSupported, setPointerSupported] = useState(false);
    const heldPointer = useRef<number | null>(null);
    const clickHistory = useRef({ at: Number.NEGATIVE_INFINITY, x: 0, y: 0, button: 0, count: 1 as 1 | 2 });
    const cancelGesture = useCallback(() => {
        heldPointer.current = null;
        viewer.current?.pointer?.({ action: 'pointer', phase: 'cancel' });
    }, []);
    useEffect(() => {
        const hidden = () => {
            if (document.hidden) cancelGesture();
        };
        window.addEventListener('blur', cancelGesture);
        document.addEventListener('visibilitychange', hidden);
        return () => {
            window.removeEventListener('blur', cancelGesture);
            document.removeEventListener('visibilitychange', hidden);
        };
    }, [cancelGesture]);
    const pointerModifiers = (event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
        Number(event.altKey) + Number(event.ctrlKey) * 2 + Number(event.metaKey) * 4 + Number(event.shiftKey) * 8;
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
        () => target?.url ?? (streaming ? (retainedHostedSession(transport, scope)?.url ?? '') : '')
    );
    const [draft, setDraft] = useState<string | null>(null);
    const [frame, setFrame] = useState<Frame | null>(null);
    useEffect(() => {
        const image = frameImage.current;
        if (!image || !pointerSupported) return;
        const preventWheel = (event: WheelEvent) => event.preventDefault();
        image.addEventListener('wheel', preventWheel, { passive: false });
        return () => image.removeEventListener('wheel', preventWheel);
    }, [!!frame, pointerSupported]);
    useEffect(() => {
        pageInput.current?.blur();
        cancelGesture();
    }, [frame?.revision, cancelGesture]);
    useEffect(() => {
        const input = pageInput.current;
        if (!input || !keyboardSupported) return;
        const start = () => {
            if (keyboardArmed.current && document.activeElement === input) composing.current = true;
        };
        const end = (event: CompositionEvent) => {
            if (!keyboardArmed.current || document.activeElement !== input) return;
            composing.current = false;
            composed.current = event.data;
            setTimeout(() => {
                composed.current = undefined;
            }, 0);
            if (event.data) viewer.current?.keyboard?.({ action: 'type', text: event.data });
            input.value = '';
        };
        input.addEventListener('compositionstart', start);
        input.addEventListener('compositionend', end);
        return () => {
            input.removeEventListener('compositionstart', start);
            input.removeEventListener('compositionend', end);
        };
    }, [!!frame, keyboardSupported]);
    const history = browserHistory(transport, `hosted:${transport.hostedBrowserGeneration ?? 0}:${projectId}`);
    const recent = useRecentPages(history);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [browserMissing, setBrowserMissing] = useState(false);
    const [toolbarUnavailable, setToolbarUnavailable] = useState(false);
    /** The page was opened again without the user asking, which happens once for each address they open. */
    const [reopened, setReopened] = useState(false);
    const address = draft ?? frame?.url ?? requested;
    const pageUrl = frame?.url ?? requested;
    const controls = toolbarUnavailable ? undefined : frame?.controls;
    const tabLabel = URL.parse(pageUrl)?.host || pageUrl;
    const binding = useWorkspaceBinding();
    const uiProjectId = binding?.uiProjectId;
    const daemonId = binding?.isLocal === false && binding.nativeProjectId === projectId ? binding.daemonId : undefined;

    const load = useCallback((address: string) => {
        setError(null);
        setBrowserMissing(false);
        setRequested(address);
        setFrame(null);
        setLoading(true);
        viewer.current?.send({ action: 'open', url: address });
    }, []);

    const open = useCallback(
        (value: string) => {
            if (!viewer.current) return;
            const address = browserAddress(value);
            if (!address || !/^https?:\/\//.test(address) || address.length > 2048) {
                if (value.trim()) toast.error({ message: m.desktop_connections_enter_a_valid_address() });
                return;
            }
            setDraft(null);
            setReopened(false);
            load(address);
            addressInput.current?.blur();
        },
        [load]
    );

    const changePage = (action: PageChange) => {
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
        viewer.current?.send(action);
    };

    useEffect(() => {
        if (!request) return;
        if (target && (!streaming || !transport.capabilities.hostedBrowserTargets)) {
            setError(m.desktop_connections_couldn_t_load_this_page());
            return;
        }
        let visitedUrl: string | undefined;
        const make = streaming
            ? (
                  request: Parameters<typeof createViewer>[0],
                  show: (frame: Frame) => void,
                  fail: (error: unknown) => void
              ) => {
                  void request;
                  return createHostedStreamViewer(
                      transport,
                      projectId,
                      scope,
                      frame => show({ ...frame, jpeg: '' }),
                      fail,
                      () => setLoading(false),
                      setKeyboardSupported,
                      () => {
                          heldPointer.current = null;
                          keyboardArmed.current = false;
                          composing.current = false;
                          composed.current = undefined;
                          if (pageInput.current) pageInput.current.value = '';
                          pageInput.current?.blur();
                      },
                      setPointerSupported,
                      target,
                      place
                          ? { folderId: place.folder.id, ...(place.workspace && { workspaceId: place.workspace.id }) }
                          : undefined
                  );
              }
            : createViewer;
        const current = make(
            (action, signal) => request.call(transport, projectId, action, signal),
            frame => {
                const favicon = 'favicon' in frame && typeof frame.favicon === 'string' ? frame.favicon : undefined;
                history.record({ url: frame.url, title: '', favicon }, visitedUrl !== frame.url);
                visitedUrl = frame.url;
                setRequested(frame.url);
                setFrame(frame);
                setLoading(false);
            },
            error => {
                setFrame(null);
                setLoading(false);
                setBrowserMissing(isBrowserMissing(error) && canSetUpHostedBrowser(transport));
                setError(
                    error instanceof TransportError ? error.message : m.desktop_connections_couldn_t_load_this_page()
                );
            },
            () => {
                setLoading(false);
                setToolbarUnavailable(true);
                toast.error({ message: m.desktop_hosted_browser_update_required() });
            }
        );
        viewer.current = current;
        if ('resize' in current && typeof current.resize === 'function') current.resize(areaRef.current);
        const offLink =
            uiProjectId && daemonId
                ? onHostedBrowserLink({ uiProjectId, daemonId, nativeProjectId: projectId }, open)
                : undefined;
        return () => {
            offLink?.();
            viewer.current = null;
            if ('detach' in current && typeof current.detach === 'function') current.detach();
            else current.close();
        };
    }, [
        projectId,
        request,
        transport,
        uiProjectId,
        daemonId,
        open,
        scope,
        streaming,
        history,
        target,
        place?.folder.id,
        place?.workspace?.id,
    ]);

    return (
        <div className={styles.root} data-browser-toast-anchor="">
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
                        icon={<BrowserFavicon src={loading ? undefined : frame?.favicon} />}
                        closeLabel={m.desktop_connections_close_v0({ v0: tabLabel })}
                        onSelect={() => addressInput.current?.focus()}
                        onClose={() => {
                            viewer.current?.close();
                            closePage();
                        }}
                    />
                )}
            </TabStrip>
            <div className={styles.toolbar}>
                <BrowserNavigationButtons
                    back={!loading && controls?.canGoBack ? () => changePage({ action: 'back' }) : undefined}
                    forward={!loading && controls?.canGoForward ? () => changePage({ action: 'forward' }) : undefined}
                    reload={
                        request && requested && !loading
                            ? () => (controls ? changePage({ action: 'reload' }) : open(pageUrl))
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
                    />
                </div>
                <PanelHeader.Actions>
                    <ViewportButton
                        hasPage={!!controls && !loading}
                        viewport={frame?.controls?.viewport ?? undefined}
                        area={streaming ? area : HOSTED_BROWSER_AUTO_SIZE}
                        send={({ viewport }) => changePage({ action: 'viewport', viewport })}
                    />
                </PanelHeader.Actions>
            </div>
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
                    </div>
                )}
                {loading && !frame && <PanelLoadingState />}
                {frame && (
                    <div className={styles.hostedViewport}>
                        <textarea
                            ref={pageInput}
                            data-hosted-page-input=""
                            aria-label={m.desktop_connections_browser_preview()}
                            disabled={!keyboardSupported || loading}
                            aria-disabled={!keyboardSupported || loading}
                            tabIndex={-1}
                            autoComplete="off"
                            autoCapitalize="off"
                            spellCheck={false}
                            style={{ position: 'absolute', opacity: 0, width: 1, height: 1, pointerEvents: 'none' }}
                            onBlur={event => {
                                if (heldPointer.current !== null) cancelGesture();
                                keyboardArmed.current = false;
                                composing.current = false;
                                composed.current = undefined;
                                event.currentTarget.value = '';
                            }}
                            onInput={event => {
                                if (!keyboardArmed.current || document.activeElement !== event.currentTarget) {
                                    event.currentTarget.value = '';
                                    return;
                                }
                                if (composing.current || (event.nativeEvent as InputEvent).isComposing) return;
                                const text = event.currentTarget.value;
                                event.currentTarget.value = '';
                                if (text && text !== composed.current)
                                    viewer.current?.keyboard?.({ action: 'type', text });
                                composed.current = undefined;
                            }}
                            onKeyDown={event => {
                                if (!keyboardArmed.current || document.activeElement !== event.currentTarget) return;
                                if (composing.current || event.nativeEvent.isComposing || event.metaKey || event.altKey)
                                    return;
                                if (
                                    ![
                                        'Enter',
                                        'Tab',
                                        'Escape',
                                        'Backspace',
                                        'Delete',
                                        'ArrowLeft',
                                        'ArrowRight',
                                        'ArrowUp',
                                        'ArrowDown',
                                        'Home',
                                        'End',
                                    ].includes(event.key)
                                )
                                    return;
                                event.preventDefault();
                                event.stopPropagation();
                                const key = `${event.ctrlKey ? 'Control+' : ''}${event.shiftKey ? 'Shift+' : ''}${event.key}`;
                                viewer.current?.keyboard?.({ action: 'key', key });
                            }}
                        />
                        <img
                            ref={frameImage}
                            className={styles.hostedFrame}
                            style={
                                streaming && !frame.controls?.viewport
                                    ? { width: '100%', height: '100%', objectFit: 'contain' }
                                    : undefined
                            }
                            src={frame.src ?? `data:image/jpeg;base64,${frame.jpeg}`}
                            onLoad={event => {
                                if (event.currentTarget.currentSrc === frame.src) viewer.current?.rendered?.(frame.src);
                            }}
                            onError={() => viewer.current?.failed?.(new Error('Browser frame could not be decoded'))}
                            alt={m.desktop_connections_browser_preview()}
                            draggable={false}
                            onClick={event => {
                                if (pointerSupported) return;
                                if (loading || event.button !== 0) return;
                                const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                                if (point) {
                                    if (keyboardSupported) {
                                        pageInput.current?.focus({ preventScroll: true });
                                        keyboardArmed.current = true;
                                    }
                                    viewer.current?.send({ action: 'click', ...point });
                                }
                            }}
                            onPointerDown={event => {
                                if (
                                    !pointerSupported ||
                                    loading ||
                                    (event.pointerType && event.pointerType !== 'mouse') ||
                                    event.button < 0 ||
                                    event.button > 2
                                )
                                    return;
                                const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                                if (!point) return;
                                event.preventDefault();
                                const last = clickHistory.current;
                                const now = performance.now();
                                const count =
                                    last.button === event.button &&
                                    now - last.at < 400 &&
                                    Math.hypot(last.x - event.clientX, last.y - event.clientY) < 5 &&
                                    last.count === 1
                                        ? 2
                                        : 1;
                                clickHistory.current = {
                                    at: now,
                                    x: event.clientX,
                                    y: event.clientY,
                                    button: event.button,
                                    count,
                                };
                                heldPointer.current = event.pointerId;
                                try {
                                    event.currentTarget.setPointerCapture(event.pointerId);
                                } catch {
                                    /* Detached or simulated pointer */
                                }
                                if (keyboardSupported && event.button === 0) {
                                    pageInput.current?.focus({ preventScroll: true });
                                    keyboardArmed.current = true;
                                }
                                if (
                                    !viewer.current?.pointer?.({
                                        action: 'pointer',
                                        phase: 'down',
                                        ...point,
                                        button: event.button === 0 ? 'left' : event.button === 1 ? 'middle' : 'right',
                                        clickCount: count,
                                        modifiers: pointerModifiers(event),
                                    })
                                )
                                    cancelGesture();
                            }}
                            onPointerMove={event => {
                                if (
                                    !pointerSupported ||
                                    loading ||
                                    (event.pointerType && event.pointerType !== 'mouse')
                                )
                                    return;
                                const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                                if (!point) {
                                    if (heldPointer.current !== null) cancelGesture();
                                    return;
                                }
                                viewer.current?.pointer?.({
                                    action: 'pointer',
                                    phase: 'move',
                                    ...point,
                                    modifiers: pointerModifiers(event),
                                });
                            }}
                            onPointerUp={event => {
                                if (!pointerSupported || heldPointer.current !== event.pointerId) return;
                                const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                                heldPointer.current = null;
                                if (point)
                                    viewer.current?.pointer?.({
                                        action: 'pointer',
                                        phase: 'up',
                                        ...point,
                                        button: event.button === 0 ? 'left' : event.button === 1 ? 'middle' : 'right',
                                        clickCount: clickHistory.current.count,
                                        modifiers: pointerModifiers(event),
                                    });
                                else cancelGesture();
                                try {
                                    event.currentTarget.releasePointerCapture(event.pointerId);
                                } catch {
                                    /* Pointer already ended */
                                }
                            }}
                            onPointerCancel={cancelGesture}
                            onLostPointerCapture={() => {
                                if (heldPointer.current !== null) cancelGesture();
                            }}
                            onContextMenu={event => {
                                if (pointerSupported) event.preventDefault();
                            }}
                            onWheel={event => {
                                if (loading) return;
                                const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                                const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 600 : 1;
                                const deltaY = boundedScroll(event.deltaY * scale);
                                if (pointerSupported && point) {
                                    viewer.current?.pointer?.({
                                        action: 'wheel',
                                        ...point,
                                        deltaX: boundedScroll(event.deltaX * scale),
                                        deltaY,
                                        modifiers: pointerModifiers(event),
                                    });
                                } else if (point && deltaY)
                                    viewer.current?.send({ action: 'scroll', ...point, deltaY });
                            }}
                        />
                    </div>
                )}
            </div>
        </div>
    );
}
