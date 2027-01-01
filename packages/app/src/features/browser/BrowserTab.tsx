import { Button } from '@clowdy/components/Button';
import { INPUT_CONTROL_AFFIX } from '@clowdy/components/Input';
import { PanelHeader } from '@clowdy/components/Panel';
import { AddTab, Tab, TabStrip } from '@clowdy/components/TabStrip';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, CursorClick } from '@clowdy/icons/14';
import { rebindNewChatDraftKey } from '@clowdy/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { browserAddress, canOpenExternally } from '../../bridge/browser';
import { fitViewport } from '../../bridge/browserDevices';
import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectUi, useRootStore } from '../../stores';
import { useOptionalProjectState } from '../../stores/hooks';
import { resolveSelection, visibleChats } from '../agents/agentTree';
import { openNewChatIn } from '../agents/openNewChat';
import { fallbackNewChatWorkspace } from '../chats/newChatDefaults';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { useCloseTarget } from '../sidePanel/closeTarget';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import { BrowserAddress } from './BrowserAddress';
import { annotationOwner, useBrowserAnnotations } from './BrowserAnnotations';
import { BrowserFavicon } from './BrowserFavicon';
import { BrowserFindBar } from './BrowserFindBar';
import { BrowserFrozenPage } from './BrowserFrozenPage';
import { PageMenuButton } from './BrowserMenu';
import { BrowserNavigationButtons } from './BrowserNavigationButtons';
import { BrowserServersCard } from './BrowserServers';
import styles from './BrowserTab.module.css';
import { ViewportButton } from './BrowserViewport';
import { BrowserWelcome } from './BrowserWelcome';
import { BrowserWorkingChip } from './BrowserWorkingChip';
import { watchBrowserBounds } from './browserBounds';
import { browserHistory, useRecentPages } from './browserHistory';
import { shouldOfferBrowserImport } from './browserImportOffer';
import { browserPreviewRoute } from './browserPreviewRoute';
import { canClearBrowsingData, openClearBrowsingData } from './ClearBrowsingDataDialog';
import { createPageFreezer } from './pageFreezer';
import { resolveRemoteBrowserFileAddress } from './resolveBrowserFileAddress';
import { siteIcons } from './siteIcons';

import type { ProjectId } from '@clowdy/protocol';
import type { BrowserBounds, BrowserCommand, BrowserState } from '../../bridge/browser';
import type { Place } from '../sidePanel/currentPlace';
import type { PanelBrowser } from './deviceBrowser';
import type { FrozenPage } from './pageFreezer';

const empty: BrowserState = { tabs: [], selectedId: null };

/**
 * The new tab the person has asked for with [+] and has not filled yet. No tab exists for it: the panel shows its new tab page, with no tab selected, and the address bar waits for an address. The
 * tab opens when one is entered. It ends when another tab is chosen or opened, or when the agent takes the tab that was selected, which is what `selectedId` and `control` say here.
 */
interface Draft {
    /** Tells one draft from the next, so the new tab page starts over. */
    key: number;
    selectedId: string | null;
    control: string | undefined;
    tabIds: readonly string[];
}

/** Tabs of another device, with the project and place its servers are read from there. */
export interface DeviceTabs {
    browser: PanelBrowser;
    projectId: ProjectId;
    place?: Place;
}

/** This computer's tabs, or with `device` those that browse through it: the same panel, without what belongs to this computer alone. */
export default function BrowserTab({ device }: { device?: DeviceTabs }) {
    const root = useRootStore();
    const { ui } = root;
    const transport = useOptionalPlaceTransport() ?? root.transport;
    const projectUi = useProjectUi();
    const bridge: PanelBrowser | undefined = device?.browser ?? window.desktop?.browser;
    const isDevice = device !== undefined;
    const historyOwner = device ? transport : bridge;
    const historySpace = device?.projectId ?? projectUi.projectId;
    const history = historyOwner && historySpace ? browserHistory(historyOwner, `native:${historySpace}`) : undefined;
    const recent = useRecentPages(history);
    const shortcutTarget = device
        ? device.place
            ? { projectId: device.projectId, place: device.place }
            : false
        : undefined;
    const [state, setState] = useState<BrowserState>(empty);
    const [initialized, setInitialized] = useState(false);
    const [welcomeOpen, setWelcomeOpen] = useState(() => !!bridge && !device && shouldOfferBrowserImport());
    const [value, setValue] = useState('');
    const [editing, setEditing] = useState(false);
    const host = useRef<HTMLDivElement>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const addressInput = useRef<HTMLInputElement>(null);
    const selectAddressOnFocus = useRef(false);
    const warnedAboutRestore = useRef(false);
    const seen = useRef({ tabCount: 0, drafting: false });
    const draftKeys = useRef(0);
    // The latest `startDraft`, for the shortcut that reaches the panel from a page.
    const startDraftRef = useRef<() => void>(() => undefined);
    const fileNavSeq = useRef(0);
    const [draft, setDraft] = useState<Draft | null>(null);
    // The page area, as the main process was last told it: what a tab with no size of its own is drawn at. It keeps its last size while a menu hides the page.
    const [area, setArea] = useState({ width: 0, height: 0 });
    // The page as a picture, while something drawn over it covers the native page.
    const [frozen, setFrozen] = useState<FrozenPage | null>(null);
    const tabCount = state.tabs.length;
    const selected = state.tabs.find(tab => tab.id === state.selectedId);
    const viewport = selected?.viewport;
    const selectedViewport = useRef(viewport);
    useLayoutEffect(() => {
        selectedViewport.current = viewport;
    }, [viewport]);
    const draftMatchesSelection =
        draft !== null && draft.selectedId === state.selectedId && draft.control === selected?.control?.phase;
    const draftFallback =
        draft !== null &&
        !draftMatchesSelection &&
        draft.selectedId !== null &&
        !state.tabs.some(tab => tab.id === draft.selectedId) &&
        state.selectedId !== null &&
        draft.tabIds.includes(state.selectedId);
    const draftHolds = draftMatchesSelection || draftFallback;
    const draftTabsChanged =
        draft !== null &&
        (draft.tabIds.length !== state.tabs.length || draft.tabIds.some((id, index) => state.tabs[index]?.id !== id));

    if (draft && (draftFallback || (draftMatchesSelection && draftTabsChanged))) {
        // Closing the previously selected tab shifts selection to a neighbor rather than choosing or opening another tab, so the draft stays open on the new selection.
        setDraft({
            ...draft,
            selectedId: state.selectedId,
            control: selected?.control?.phase,
            tabIds: state.tabs.map(tab => tab.id),
        });
    } else if (draft && !draftHolds) {
        // A draft that no longer holds is gone for good: choosing the same tab again later does not bring it back.
        setDraft(null);
    }

    // With no tabs at all the panel is on its new tab page, as it is on a draft: nothing is opened until an address is entered. Before the first state is read nothing is known.
    const drafting = initialized && (tabCount === 0 || draftHolds);
    // The tab the toolbar and the address belong to. A draft has none.
    const current = drafting ? undefined : selected;
    // A blank tab the agent controls is not ours to fill or to load a server into.
    const blankTab = current?.url === 'about:blank' && !current.control;
    const hasSelectedPage = selected !== undefined;
    const canShowPage = hasSelectedPage || tabCount === 0;
    const viewportFit = current?.viewport ? fitViewport(current.viewport, area) : undefined;
    // The page on show, for the message the person sends beside it: not the new tab page, a blank page or the offer that covers the panel.
    const shownUrl = current && !welcomeOpen && current.url !== 'about:blank' ? current.url : null;
    const shownTitle = current?.title ?? '';
    // The browser can show a pinned place while the visible composer belongs to another device.
    const panelProject = useOptionalProjectState();
    const pinned = projectUi.sidePanelPlace !== null && projectUi.sidePanelPlace !== undefined;
    const composerBinding = pinned ? root.activePlaceBinding(projectUi.projectId) : undefined;
    const project = pinned ? composerBinding?.state : panelProject;
    const annotationTransport = pinned ? composerBinding?.transport : transport;
    const projectMatchesUi =
        project !== undefined &&
        (project.id === projectUi.projectId || root.uiProjectIdFor(project.id) === projectUi.projectId);
    const selection = projectMatchesUi
        ? resolveSelection(
              project.chats,
              visibleChats([...project.chats.values()], projectUi.chatOrder),
              project.runs,
              projectUi.chatId,
              projectUi.runId,
              projectUi.draft,
              !!projectUi.checkout
          )
        : undefined;
    const daemonProjectId = projectMatchesUi
        ? project.id
        : pinned || (projectUi.draft && projectUi.draftDaemonId)
          ? undefined
          : projectUi.projectId;
    const chatId = selection?.chat?.id ?? (selection ? null : projectUi.chatId);
    const owner = !selection?.run ? annotationOwner(projectUi.projectId, chatId, projectUi.draftId) : '';
    const nativeDraftId =
        daemonProjectId &&
        (chatId || daemonProjectId === projectUi.projectId
            ? owner
            : rebindNewChatDraftKey(owner, projectUi.projectId, daemonProjectId));
    const annotatable = current && shownUrl && !current.control && !current.error && !current.loading;
    const checkout = projectUi.checkout;

    const comments = useBrowserAnnotations(
        bridge?.annotation,
        annotationTransport,
        daemonProjectId && nativeDraftId && annotatable
            ? { owner, draftId: nativeDraftId, projectId: daemonProjectId, tabId: current.id }
            : undefined,
        !owner &&
            daemonProjectId &&
            !projectUi.runId &&
            !selection?.run &&
            annotatable &&
            (!checkout ||
                (projectMatchesUi && project.project.folders.some(folder => folder.id === checkout.folder.id)))
            ? () => {
                  if (checkout && project)
                      openNewChatIn(project, projectUi, checkout.folder, checkout.workspace, checkout.daemonId);
                  else {
                      const workspace = fallbackNewChatWorkspace();
                      projectUi.openDraft([], null, workspace, null, composerBinding?.daemonId, {
                          automaticWorkspace: workspace?.mode === 'new',
                      });
                  }
              }
            : undefined,
        bridge?.onAnnotationResult,
        viewportFit ?? { x: 0, y: 0, ...area }
    );
    useEffect(() => {
        // What the message says is on show is what the agent can take over, and that is a local tab only.
        projectUi.setBrowserPage(shownUrl && !isDevice ? { url: shownUrl, title: shownTitle } : null);
        return () => projectUi.setBrowserPage(null);
    }, [projectUi, shownUrl, shownTitle, isDevice]);
    const displayAddress = value.replace(/^https?:\/\//i, '');
    const addressParts = /^https?:\/\/([^/?#]+)([/?#].*)$/i.exec(value);
    const send = (command: BrowserCommand) => {
        if (
            command.type === 'new' ||
            command.type === 'navigate' ||
            command.type === 'select' ||
            command.type === 'back' ||
            command.type === 'forward' ||
            command.type === 'reload' ||
            command.type === 'close'
        ) {
            fileNavSeq.current++;
        }
        void bridge
            ?.command(command)
            .catch(() => toast.error({ message: m.desktop_connections_couldn_t_update_the_browser() }));
    };
    const openPage = (url: string) => {
        fileNavSeq.current++;
        if (drafting) {
            void bridge
                ?.command({ type: 'new', url })
                .then(() => setDraft(null))
                .catch(() => toast.error({ message: m.desktop_connections_couldn_t_open_a_browser_tab() }));
        } else send({ type: 'navigate', url });
        addressInput.current?.blur();
    };

    useEffect(
        () => () => {
            fileNavSeq.current++;
        },
        [transport, device?.projectId, device?.place?.folder.id, device?.place?.workspace?.id]
    );

    useEffect(() => {
        if (!bridge) return;
        let active = true;
        const apply = (next: BrowserState) => {
            if (!active) return;
            setState(next);
            // Icons are kept by address, and localhost of a device is another site.
            if (!isDevice) siteIcons.rememberTabs(next.tabs);
            if (history && (next.space === undefined || next.space === historySpace)) history.recordSelectedTab(next);
            if (next.sessionRestoreAvailable === false && !warnedAboutRestore.current) {
                warnedAboutRestore.current = true;
                toast.error({ message: m.desktop_connections_browser_tabs_couldn_t_be_saved_or_restored() });
            }
        };
        const off = bridge.onState(apply);
        const offFocus = bridge.onFocusAddress(() => {
            const input = addressInput.current;
            if (!input) return;
            if (document.activeElement === input) input.select();
            else {
                selectAddressOnFocus.current = true;
                input.focus();
            }
        });
        void bridge.command({ type: 'state' }).then(next => {
            apply(next);
            if (active) setInitialized(true);
        });
        const offNewTab = bridge.onNewTab?.(() => startDraftRef.current());
        return () => {
            active = false;
            off();
            offFocus();
            offNewTab?.();
            void bridge.command({ type: 'bounds', bounds: null }).catch(() => undefined);
        };
    }, [bridge, isDevice, history, historySpace]);
    // Closing the last tab shuts the panel, as closing the last file does in Files. Opening the panel again starts with a new tab. A browser that had no tabs when it came on show or still has an open new-tab draft is left alone.
    useEffect(() => {
        const previous = seen.current;

        seen.current = { tabCount, drafting };
        if (previous.tabCount > 0 && !previous.drafting && tabCount === 0 && closeWithLastTab.enabled)
            projectUi.closeSidePanel();
    }, [tabCount, drafting, projectUi]);
    useEffect(() => {
        if (!ui.settingsOpen && welcomeOpen && !shouldOfferBrowserImport()) setWelcomeOpen(false);
    }, [ui.settingsOpen, welcomeOpen]);
    useLayoutEffect(() => {
        if (editing && selectAddressOnFocus.current) {
            selectAddressOnFocus.current = false;
            addressInput.current?.select();
        }
    }, [editing]);
    useEffect(() => {
        if (!editing) setValue(current?.url === 'about:blank' ? '' : (current?.url ?? ''));
    }, [current?.url, editing]);
    useEffect(() => {
        if (!bridge || !host.current || !canShowPage) return;
        // Something drawn over the page (a menu, a tooltip, a dialog) cannot stand above the native view: the page is taken as a picture and drawn in its place until it is free again.
        let nativeBounds: BrowserBounds | null = null;
        const capture = hasSelectedPage ? bridge.freeze : undefined;
        const freezer = createPageFreezer({
            send: bounds => {
                nativeBounds = bounds;
                void bridge.command({ type: 'bounds', bounds }).catch(console.error);
            },
            freeze:
                capture &&
                (async () => {
                    if (!nativeBounds) return null;
                    // Keep the geometry from capture so later panel or viewport changes cannot move the picture.
                    const { width, height } = nativeBounds;
                    const viewport = selectedViewport.current;
                    const image = await capture();
                    return image ? { image, area: { width, height }, viewport } : null;
                }),
            show: setFrozen,
        });
        const stop = watchBrowserBounds(
            host.current,
            (bounds, covered) => {
                // The preview draws the page at this size when the panel closes, so its frame takes the same shape.
                if (bounds) browserPreviewRoute.setPanelArea({ width: bounds.width, height: bounds.height });
                if (bounds)
                    setArea(previous =>
                        previous.width === bounds.width && previous.height === bounds.height
                            ? previous
                            : { width: bounds.width, height: bounds.height }
                    );
                freezer.update(bounds, covered);
            },
            { reserveBottom: '[data-browser-preview][data-beside-browser]:not([data-standby])' }
        );
        return () => {
            stop();
            freezer.stop();
        };
    }, [bridge, canShowPage, hasSelectedPage]);

    useLayoutEffect(() => {
        if (!hasSelectedPage) setFrozen(null);
        if (!canShowPage) void bridge?.command({ type: 'bounds', bounds: null });
    }, [bridge, canShowPage, hasSelectedPage]);

    // [+] and Cmd+T: the address bar is put in front of the new tab page, empty and ready for the address.
    const startDraft = () => {
        if (!drafting) {
            setDraft({
                key: ++draftKeys.current,
                selectedId: state.selectedId,
                control: selected?.control?.phase,
                tabIds: state.tabs.map(tab => tab.id),
            });
            setValue('');
        }

        selectAddressOnFocus.current = true;
        addressInput.current?.focus();
    };
    startDraftRef.current = startDraft;

    useCloseTarget(rootRef, {
        close: () => {
            if (drafting && tabCount > 0) {
                setDraft(null);
                return;
            }
            if (selected) {
                if (selected.control?.phase !== 'active') send({ type: 'close', id: selected.id });
                return;
            }
            projectUi.closeSidePanel();
        },
    });

    if (!bridge)
        return <div className={styles.message}>{m.desktop_connections_browser_is_available_in_the_desktop_app()}</div>;
    return (
        <div ref={rootRef} className={styles.root} data-browser-toast-anchor="">
            <TabStrip
                aria-label={m.desktop_connections_browser_tabs()}
                end={
                    <div className={styles.close}>
                        <ClosePanelButton />
                    </div>
                }
                afterTabs={
                    // The place of a tab that is not opened yet: it is the active one while the new tab page shows, and with no tab at all it says what it is.
                    <AddTab
                        label={m.desktop_connections_new_tab()}
                        active={drafting}
                        showLabel={tabCount === 0}
                        onPress={startDraft}
                    />
                }
            >
                {state.tabs.map(tab => {
                    const agentWorking = tab.control?.phase === 'active';
                    const status = agentWorking ? m.desktop_connections_agent_working() : undefined;

                    return (
                        <Tab
                            key={tab.id}
                            label={
                                tab.url === 'about:blank'
                                    ? m.desktop_connections_new_tab()
                                    : tab.title || tab.url || m.desktop_connections_new_tab()
                            }
                            aria-description={status}
                            tooltip={status ?? tab.url}
                            icon={agentWorking ? <CursorClick /> : <BrowserFavicon src={tab.favicon} />}
                            active={!drafting && tab.id === state.selectedId}
                            closeLabel={m.desktop_connections_close_v0({ v0: tab.title || 'tab' })}
                            onSelect={() => {
                                setDraft(null);
                                send({ type: 'select', id: tab.id });
                            }}
                            onClose={agentWorking ? undefined : () => send({ type: 'close', id: tab.id })}
                        />
                    );
                })}
            </TabStrip>
            <div className={styles.toolbar}>
                <BrowserNavigationButtons
                    back={current?.canGoBack ? () => send({ type: 'back' }) : undefined}
                    forward={current?.canGoForward ? () => send({ type: 'forward' }) : undefined}
                    reload={current ? () => send({ type: 'reload' }) : undefined}
                    stop={current?.loading ? () => send({ type: 'stop' }) : undefined}
                />
                <div className={styles.addressContainer}>
                    <BrowserAddress
                        variant="bordered"
                        size="sm"
                        recent={recent}
                        target={shortcutTarget}
                        className={
                            !editing && addressParts && current?.control?.phase !== 'active'
                                ? styles.addressPreview
                                : undefined
                        }
                        addressPreview={
                            !editing &&
                            addressParts &&
                            current?.control?.phase !== 'active' && (
                                <div className={styles.addressText} aria-hidden="true">
                                    <span>{addressParts[1]}</span>
                                    <span className={styles.addressRemainder}>{addressParts[2]}</span>
                                </div>
                            )
                        }
                        aria-label={m.desktop_connections_address_or_search()}
                        inputRef={addressInput}
                        placeholder={m.desktop_connections_search_or_enter_address()}
                        value={editing ? value : displayAddress}
                        onChange={setValue}
                        onMouseDown={event => {
                            if (event.button === 0 && document.activeElement !== addressInput.current) {
                                event.preventDefault();
                                addressInput.current?.focus();
                            }
                        }}
                        onFocus={() => {
                            selectAddressOnFocus.current = true;
                            setEditing(true);
                        }}
                        onBlur={() => setEditing(false)}
                        onSubmit={address => {
                            const url = browserAddress(address);
                            if (url && device && url.startsWith('file:')) {
                                const seq = ++fileNavSeq.current;
                                void resolveRemoteBrowserFileAddress(url, {
                                    transport,
                                    projectId: device.projectId,
                                    place: device.place,
                                }).then(resolved => {
                                    if (fileNavSeq.current !== seq) return;
                                    if (resolved.ok) openPage(resolved.url);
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
                            if (url) openPage(url);
                            else if (address.trim())
                                toast.error({ message: m.desktop_connections_enter_a_valid_address() });
                        }}
                    >
                        {current?.control?.phase === 'active' && (
                            <BrowserWorkingChip slot="suffix" className={styles.controlBadge} />
                        )}
                        {!device && (
                            <Button
                                slot="suffix"
                                data-input-affix={INPUT_CONTROL_AFFIX}
                                variant="filling"
                                color="secondary"
                                size="xs"
                                iconOnly
                                aria-label={m.desktop_connections_open_in_external_browser()}
                                tooltip={m.desktop_connections_open_in_external_browser()}
                                isDisabled={!current || !canOpenExternally(current.url)}
                                onPress={() => {
                                    if (current)
                                        void bridge.command({ type: 'openExternal', id: current.id }).catch(() =>
                                            toast.error({
                                                message:
                                                    m.desktop_connections_couldn_t_open_the_page_in_the_external_browser(),
                                            })
                                        );
                                }}
                            >
                                <ArrowUpRight aria-hidden />
                            </Button>
                        )}
                    </BrowserAddress>
                </div>
                <PanelHeader.Actions>
                    {comments.button}
                    <ViewportButton hasPage={!!current} viewport={current?.viewport} area={area} send={send} />
                    <PageMenuButton
                        hasPage={!!current}
                        zoom={current?.zoom ?? 100}
                        send={send}
                        onClearData={!device && canClearBrowsingData() ? openClearBrowsingData : undefined}
                        onOpenSettings={() => ui.openSettings('browser')}
                    />
                </PanelHeader.Actions>
            </div>
            {current?.find && (
                // One bar for each tab, so a tab that is chosen starts from its own search.
                <BrowserFindBar
                    key={current.id}
                    find={current.find}
                    onFind={(text, options) => send({ type: 'find', text, ...options })}
                    onClose={() => send({ type: 'stopFind' })}
                />
            )}
            {current?.control &&
                current.control.phase !== 'active' &&
                !(current.control.phase === 'isolated' && current.control.isolation === 'cleanup') && (
                    <div className={styles.toolbar}>
                        <span role="status" aria-live="polite">
                            {current.control.phase === 'paused'
                                ? m.desktop_connections_paused()
                                : current.control.phase === 'isolated'
                                  ? current.control.isolation === 'dialog'
                                      ? m.desktop_connections_a_page_dialog_is_keeping_this_tab_isolated()
                                      : m.desktop_connections_this_tab_is_isolated_while_browser_control_is_ending()
                                  : m.desktop_connections_handed_off_to_you()}
                        </span>
                        {current.control.phase === 'isolated' ? (
                            current.control.isolation === 'dialog' && (
                                <Button
                                    size="xs"
                                    variant="filling"
                                    color="secondary"
                                    isDisabled={!current.control.retryAvailable}
                                    onPress={() => send({ type: 'agentRetry', id: current.id })}
                                >
                                    {m.desktop_connections_retry_dismissal()}
                                </Button>
                            )
                        ) : (
                            <Button
                                size="xs"
                                variant="filling"
                                color="secondary"
                                onPress={() =>
                                    send({
                                        type: current.control?.phase === 'paused' ? 'agentResume' : 'agentDone',
                                    })
                                }
                            >
                                {current.control.phase === 'paused'
                                    ? m.desktop_connections_resume()
                                    : m.desktop_conversation_done()}
                            </Button>
                        )}
                    </div>
                )}
            <div className={styles.page} ref={host} data-scrolls-itself="">
                {viewportFit && area.width > 0 && area.height > 0 && !welcomeOpen && !blankTab && !current?.error && (
                    <div
                        className={styles.viewportFrame}
                        aria-hidden="true"
                        style={{
                            left: viewportFit.x,
                            top: viewportFit.y,
                            width: viewportFit.width,
                            height: viewportFit.height,
                        }}
                    />
                )}
                <BrowserWelcome
                    isOpen={welcomeOpen}
                    onLater={() => setWelcomeOpen(false)}
                    onImport={() => {
                        ui.openSettings('browser');
                        setWelcomeOpen(false);
                    }}
                />
                {initialized && !welcomeOpen && (drafting || (blankTab && !(isDevice && current.error))) && (
                    // A card of its own for each empty tab and each draft, so a start that was pressed in one never loads in another. A draft has no tab to load into: its server opens a new one.
                    <BrowserServersCard
                        key={drafting ? `draft-${draft?.key ?? 'first'}` : current?.id}
                        mode={drafting ? 'browser-new-tab' : 'navigate'}
                        coversPage={tabCount > 0}
                        recent={{ pages: recent, open: openPage }}
                        preview={
                            device?.place && {
                                projectId: device.projectId,
                                place: device.place,
                                open: url => send(drafting ? { type: 'new', url } : { type: 'navigate', url }),
                            }
                        }
                    />
                )}
                {comments.footer}
                {comments.preview}
                {comments.editor}
                {current?.error && (
                    <div className={styles.message}>{m.desktop_connections_couldn_t_load_this_page()}</div>
                )}
                {frozen && !current?.error && <BrowserFrozenPage page={frozen} />}
            </div>
        </div>
    );
}
