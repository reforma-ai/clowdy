import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { INPUT_CONTROL_AFFIX, Input } from '@clowdy/components/Input';
import { PanelHeader } from '@clowdy/components/Panel';
import { AddTab, Tab, TabStrip } from '@clowdy/components/TabStrip';
import { toast } from '@clowdy/components/Toast';
import { ArrowLeft, ArrowRight, ArrowUpRight, Close, CursorClick, Refresh } from '@clowdy/icons/14';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

import { browserAddress, canOpenExternally } from '../../../shared/browser';
import { fitViewport } from '../../../shared/browserDevices';
import { useProjectUi, useRootStore } from '../../stores';
import { resolveSelection, visibleChats } from '../agents/agentTree';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import { useChatWorkspace } from '../sidePanel/workspaceTarget';
import { annotationOwner, useBrowserAnnotations } from './BrowserAnnotations';
import { BrowserFavicon } from './BrowserFavicon';
import { BrowserFindBar } from './BrowserFindBar';
import { BrowserFrozenPage } from './BrowserFrozenPage';
import { PageMenuButton } from './BrowserMenu';
import { BrowserServersCard } from './BrowserServers';
import styles from './BrowserTab.module.css';
import { ViewportButton } from './BrowserViewport';
import { BrowserWelcome } from './BrowserWelcome';
import { watchBrowserBounds } from './browserBounds';
import { shouldOfferBrowserImport } from './browserImportOffer';
import { browserPreviewRoute } from './browserPreviewRoute';
import { canClearBrowsingData, openClearBrowsingData } from './ClearBrowsingDataDialog';
import { createPageFreezer } from './pageFreezer';
import { siteIcons } from './siteIcons';
import { isProtectedPreview, workspaceBrowserState } from './workspaceBrowserState';

import type { BrowserCommand, BrowserState } from '../../../shared/browser';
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
}

export default function BrowserTab() {
    const workspace = useChatWorkspace();
    const routed = workspace !== undefined;
    const previewOrigin = useSyncExternalStore(
        workspace?.subscribe ?? noSubscribe,
        workspace?.previewOrigin ?? noOrigin
    );
    const root = useRootStore();
    const { ui, transport } = root;
    const projectUi = useProjectUi();
    const bridge = window.desktop?.browser;
    const [windowState, setState] = useState<BrowserState>(empty);
    const state = workspaceBrowserState(windowState, routed, workspace?.isAvailable() ? previewOrigin : undefined);
    const [initialized, setInitialized] = useState(false);
    const [welcomeOpen, setWelcomeOpen] = useState(() => !routed && !!bridge && shouldOfferBrowserImport());
    const [value, setValue] = useState('');
    const [editing, setEditing] = useState(false);
    const host = useRef<HTMLDivElement>(null);
    const addressInput = useRef<HTMLInputElement>(null);
    const selectAddressOnFocus = useRef(false);
    const warnedAboutRestore = useRef(false);
    const seenTabCount = useRef(0);
    const draftKeys = useRef(0);
    // The latest `startDraft`, for the shortcut that reaches the panel from a page.
    const startDraftRef = useRef<() => void>(() => undefined);
    const [draft, setDraft] = useState<Draft | null>(null);
    // The page area, as the main process was last told it: what a tab with no size of its own is drawn at. It keeps its last size while a menu hides the page.
    const [area, setArea] = useState({ width: 0, height: 0 });
    // The page as a picture, while something drawn over it covers the native page.
    const [frozen, setFrozen] = useState<FrozenPage | null>(null);
    const tabCount = state.tabs.length;
    const selected = state.tabs.find(tab => tab.id === state.selectedId);
    const draftHolds =
        draft !== null && draft.selectedId === state.selectedId && draft.control === selected?.control?.phase;

    // A draft that no longer holds is gone for good: choosing the same tab again later does not bring it back.
    if (draft && !draftHolds) setDraft(null);

    // With no tabs at all the panel is on its new tab page, as it is on a draft: nothing is opened until an address is entered. Before the first state is read nothing is known.
    const drafting = initialized && (tabCount === 0 || draftHolds);
    // The tab the toolbar and the address belong to. A draft has none.
    const current = drafting ? undefined : selected;
    // A blank tab the agent controls is not ours to fill or to load a server into.
    const blankTab = current?.url === 'about:blank' && !current.control;
    const visibleSelection = useRef(false);
    visibleSelection.current = !!selected || (!routed && !windowState.tabs.some(tab => isProtectedPreview(tab.url)));
    const viewportFit = current?.viewport ? fitViewport(current.viewport, area) : undefined;
    // The page on show, for the message the person sends beside it: not the new tab page, a blank page or the offer that covers the panel.
    const shownUrl = current && !welcomeOpen && current.url !== 'about:blank' ? current.url : null;
    const shownTitle = current?.title ?? '';
    // Match the chat actually shown by Agents, including a remembered chat that
    // has disappeared and the first chat shown in its place. A sub-agent has no composer.
    const project = root.selectedProject;
    const selection =
        project && project.id === projectUi.projectId
            ? resolveSelection(
                  project.chats,
                  visibleChats([...project.chats.values()], projectUi.chatOrder),
                  project.runs,
                  projectUi.chatId,
                  projectUi.runId,
                  projectUi.draft
              )
            : undefined;
    const owner =
        !routed && !selection?.run
            ? annotationOwner(
                  projectUi.projectId,
                  selection?.chat?.id ?? (selection ? null : projectUi.chatId),
                  projectUi.draftId
              )
            : '';

    const comments = useBrowserAnnotations(
        bridge?.annotation,
        transport,
        owner && current && shownUrl && !current.control && !current.error && !current.loading
            ? { owner, projectId: projectUi.projectId, tabId: current.id }
            : undefined,
        !routed &&
            !owner &&
            projectUi.projectId &&
            !projectUi.runId &&
            !selection?.run &&
            current &&
            shownUrl &&
            !current.control &&
            !current.error &&
            !current.loading
            ? () => projectUi.openDraft()
            : undefined,
        bridge?.onAnnotationResult,
        viewportFit ?? { x: 0, y: 0, ...area }
    );
    useEffect(() => {
        projectUi.setBrowserPage(!routed && shownUrl ? { url: shownUrl, title: shownTitle } : null);
        return () => projectUi.setBrowserPage(null);
    }, [projectUi, shownUrl, shownTitle, routed]);
    const displayAddress = value.replace(/^https?:\/\//i, '');
    const addressParts = /^https?:\/\/([^/?#]+)([/?#].*)$/i.exec(value);
    const send = (command: BrowserCommand) => {
        if (routed && (command.type === 'navigate' || command.type === 'new')) {
            try {
                if (!previewOrigin || !('url' in command) || new URL(command.url!).origin !== previewOrigin)
                    throw new Error();
            } catch {
                toast.error({ message: 'Open a configured server to preview this worktree' });
                return;
            }
        }
        void bridge?.command(command).catch(() => toast.error({ message: 'Couldn’t update the browser' }));
    };

    useEffect(() => {
        if (!bridge) return;
        let active = true;
        const off = bridge.onState(next => {
            if (active) {
                setState(next);
                siteIcons.rememberTabs(next.tabs);
                if (next.sessionRestoreAvailable === false && !warnedAboutRestore.current) {
                    warnedAboutRestore.current = true;
                    toast.error({ message: 'Browser tabs couldn’t be saved or restored' });
                }
            }
        });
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
            if (!active) return;
            setState(next);
            siteIcons.rememberTabs(next.tabs);
            setInitialized(true);
            if (next.sessionRestoreAvailable === false && !warnedAboutRestore.current) {
                warnedAboutRestore.current = true;
                toast.error({ message: 'Browser tabs couldn’t be saved or restored' });
            }
        });
        const offNewTab = bridge.onNewTab?.(() => startDraftRef.current());
        return () => {
            active = false;
            off();
            offFocus();
            offNewTab?.();
            void bridge.command({ type: 'bounds', bounds: null });
        };
    }, [bridge]);
    // Closing the last tab shuts the panel, as closing the last file does in Files. Opening the panel again starts with a new tab. A browser that had no tabs when it came on show is left alone.
    useEffect(() => {
        const previous = seenTabCount.current;

        seenTabCount.current = tabCount;
        if (previous > 0 && tabCount === 0 && closeWithLastTab.enabled) projectUi.closeSidePanel();
    }, [tabCount, projectUi]);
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
        if (!bridge || !host.current) return;
        // Something drawn over the page (a menu, a tooltip, a dialog) cannot stand above the native view: the page is taken as a picture and drawn in its place until it is free again.
        const freezer = createPageFreezer({
            send: bounds =>
                void bridge
                    .command({ type: 'bounds', bounds: visibleSelection.current ? bounds : null })
                    .catch(console.error),
            freeze: bridge.freeze,
            show: setFrozen,
        });
        const stop = watchBrowserBounds(host.current, (bounds, covered) => {
            // The preview draws the page at this size when the panel closes, so its frame takes the same shape.
            if (bounds) browserPreviewRoute.setPanelArea({ width: bounds.width, height: bounds.height });
            if (bounds)
                setArea(previous =>
                    previous.width === bounds.width && previous.height === bounds.height
                        ? previous
                        : { width: bounds.width, height: bounds.height }
                );
            freezer.update(bounds, covered);
        });
        return () => {
            stop();
            freezer.stop();
        };
    }, [bridge]);

    useLayoutEffect(() => {
        if (!selected) {
            setFrozen(null);
            void bridge?.command({ type: 'bounds', bounds: null });
        }
    }, [bridge, selected?.id, previewOrigin]);

    // [+] and Cmd+T: the address bar is put in front of the new tab page, empty and ready for the address.
    const startDraft = () => {
        if (!drafting) {
            setDraft({ key: ++draftKeys.current, selectedId: state.selectedId, control: selected?.control?.phase });
            setValue('');
        }

        selectAddressOnFocus.current = true;
        addressInput.current?.focus();
    };
    startDraftRef.current = startDraft;

    if (!bridge) return <div className={styles.message}>Browser is available in the desktop app</div>;
    return (
        <div className={styles.root} data-browser-toast-anchor="">
            <TabStrip
                aria-label="Browser tabs"
                end={
                    <div className={styles.close}>
                        <ClosePanelButton />
                    </div>
                }
                afterTabs={
                    // The place of a tab that is not opened yet: it is the active one while the new tab page shows, and with no tab at all it says what it is.
                    <AddTab label="New tab" active={drafting} showLabel={tabCount === 0} onPress={startDraft} />
                }
            >
                {state.tabs.map(tab => (
                    <Tab
                        key={tab.id}
                        label={tab.url === 'about:blank' ? 'New tab' : tab.title || tab.url || 'New tab'}
                        tooltip={tab.url}
                        icon={<BrowserFavicon src={tab.favicon} />}
                        active={!drafting && tab.id === state.selectedId}
                        closeLabel={`Close ${tab.title || 'tab'}`}
                        onSelect={() => {
                            setDraft(null);
                            send({ type: 'select', id: tab.id });
                        }}
                        onClose={() => send({ type: 'close', id: tab.id })}
                    />
                ))}
            </TabStrip>
            <div className={styles.toolbar}>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label="Back"
                    isDisabled={!current?.canGoBack}
                    onPress={() => send({ type: 'back' })}
                >
                    <ArrowLeft />
                </Button>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label="Forward"
                    isDisabled={!current?.canGoForward}
                    onPress={() => send({ type: 'forward' })}
                >
                    <ArrowRight />
                </Button>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label={current?.loading ? 'Stop loading' : 'Reload'}
                    isDisabled={!current}
                    onPress={() => send({ type: current?.loading ? 'stop' : 'reload' })}
                >
                    {current?.loading ? <Close /> : <Refresh />}
                </Button>
                <div className={styles.addressContainer}>
                    <Input
                        type="text"
                        variant="bordered"
                        size="sm"
                        className={
                            !editing && addressParts && current?.control?.phase !== 'active'
                                ? styles.addressPreview
                                : undefined
                        }
                        aria-label="Address or search"
                        inputRef={addressInput}
                        placeholder="Search or enter address"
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
                        onSubmit={() => {
                            const url = browserAddress(value);
                            if (routed) {
                                send(drafting ? { type: 'new', url: url ?? '' } : { type: 'navigate', url: url ?? '' });
                                return;
                            }
                            if (url) {
                                if (drafting)
                                    // The tab opens now, and the draft is over even when the tab that is shown again was the one selected before it.
                                    void bridge
                                        .command({ type: 'new', url })
                                        .then(() => setDraft(null))
                                        .catch(() => toast.error({ message: 'Couldn’t open a browser tab' }));
                                else send({ type: 'navigate', url });
                                addressInput.current?.blur();
                            } else if (value.trim()) toast.error({ message: 'Enter a valid address' });
                        }}
                    >
                        {current?.control?.phase === 'active' && (
                            <Chip slot="suffix" tone="neutral" icon={<CursorClick />} className={styles.controlBadge}>
                                <span role="status" aria-live="polite">
                                    Agent controls this tab
                                </span>
                            </Chip>
                        )}
                        <Button
                            slot="suffix"
                            data-input-affix={INPUT_CONTROL_AFFIX}
                            variant="filling"
                            color="secondary"
                            size="xs"
                            iconOnly
                            aria-label="Open in external browser"
                            tooltip="Open in external browser"
                            isDisabled={routed || !current || !canOpenExternally(current.url)}
                            onPress={() => {
                                if (current)
                                    void bridge
                                        .command({ type: 'openExternal', id: current.id })
                                        .catch(() =>
                                            toast.error({ message: 'Couldn’t open the page in the external browser' })
                                        );
                            }}
                        >
                            <ArrowUpRight aria-hidden />
                        </Button>
                    </Input>
                    {!editing && addressParts && current?.control?.phase !== 'active' && (
                        <div className={styles.addressText} aria-hidden="true">
                            <span>{addressParts[1]}</span>
                            <span className={styles.addressRemainder}>{addressParts[2]}</span>
                        </div>
                    )}
                </div>
                <PanelHeader.Actions>
                    {comments.button}
                    <ViewportButton hasPage={!!current} viewport={current?.viewport} area={area} send={send} />
                    <PageMenuButton
                        hasPage={!!current}
                        zoom={current?.zoom ?? 100}
                        send={send}
                        onClearData={canClearBrowsingData() ? openClearBrowsingData : undefined}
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
            {current?.control && current.control.phase !== 'active' && (
                <div className={styles.toolbar}>
                    <span role="status" aria-live="polite">
                        {current.control.phase === 'paused'
                            ? 'Paused'
                            : current.control.phase === 'isolated'
                              ? current.control.isolation === 'dialog'
                                  ? 'A page dialog is keeping this tab isolated'
                                  : current.control.isolation === 'cleanup'
                                    ? 'Browser control could not finish safely'
                                    : 'This tab is isolated while browser control is ending'
                              : 'Handed off to you'}
                    </span>
                    {current.control.phase === 'isolated' ? (
                        <>
                            {current.control.isolation === 'dialog' && (
                                <Button
                                    size="xs"
                                    variant="filling"
                                    color="secondary"
                                    isDisabled={!current.control.retryAvailable}
                                    onPress={() => send({ type: 'agentRetry', id: current.id })}
                                >
                                    Retry dismissal
                                </Button>
                            )}
                            <Button
                                size="xs"
                                variant="filling"
                                color="secondary"
                                onPress={() => send({ type: 'agentClose', id: current.id })}
                            >
                                Close tab
                            </Button>
                        </>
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
                            {current.control.phase === 'paused' ? 'Resume' : 'Done'}
                        </Button>
                    )}
                </div>
            )}
            <div className={styles.page} ref={host}>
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
                {initialized && !welcomeOpen && (drafting || blankTab) && (
                    // A card of its own for each empty tab and each draft, so a start that was pressed in one never loads in another. A draft has no tab to load into: its server opens a new one.
                    <BrowserServersCard
                        key={drafting ? `draft-${draft?.key ?? 'first'}` : current?.id}
                        mode={drafting ? 'browser-new-tab' : 'navigate'}
                        coversPage={tabCount > 0}
                    />
                )}
                {comments.footer}
                {comments.preview}
                {comments.editor}
                {current?.error && <div className={styles.message}>Couldn't load this page</div>}
                {frozen && !current?.error && (
                    <BrowserFrozenPage page={frozen} area={area} viewport={current?.viewport} />
                )}
            </div>
        </div>
    );
}

const noSubscribe = () => () => {};
const noOrigin = () => undefined;
