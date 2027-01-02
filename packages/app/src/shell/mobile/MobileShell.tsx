import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { useAppLocale } from '@clowdy/i18n/react';
import { Message } from '@clowdy/icons/14';
import { LeftSidebar, RightSidebar, Settings } from '@clowdy/icons/16';
import { useBackLayer } from '@clowdy/lib/backLayers';
import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { useVisualViewportFrame } from '@clowdy/lib/visualViewport';
import { observer } from 'mobx-react-lite';
import { createContext, use, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

import { SpaceSwitcher } from '../../features/agents/SpaceSwitcher';
import { ClientTrustNotice } from '../../features/backends/ClientTrustNotice';
import { newChatDraftKey } from '../../features/chats/composerDrafts';
import { composerEngine } from '../../features/chats/composerEngine';
import { ActivePlaceProvider, PanelTabItems, SidePanelContent, useSidePanel } from '../../features/sidePanel';
import { visiblePanelTabs } from '../../features/sidePanel/panelOrder';
import { storedSidePanelWidth, writeSidePanelWidth } from '../../features/sidePanel/panelWidth';
import { railLabels } from '../../features/sidePanel/railLabelsPreference';
import { ScreenLayoutContext } from '../../shared';
import { ActivityIndicator } from '../../shared/ActivityIndicator';
import { RailItem } from '../../shared/RailItem';
import { useRootStore } from '../../stores';
import { browserStorage } from '../../stores/storage';
import { Outlet } from '../Outlet';
import { ShellOverlays } from '../ShellOverlays';
import { ChatUsageStatus } from '../UsageStatus';
import { useShellServices } from '../useShellServices';
import { InfoEdge } from './InfoEdge';
import { MobileListActions, MobileUpdateButton } from './MobileListActions';
import styles from './MobileShell.module.css';
import { type MobileView, useViewSwipe } from './useViewSwipe';
import { WaitingButton, waitingTotal } from './WaitingButton';

import type { CSSProperties } from 'react';
import type { SidebarLayoutProps } from '../../shared';
import type { SidePanelTab } from '../../stores';

/** How long a view takes to slide in or out, in milliseconds. The stylesheet has the same number. */
const SLIDE = 240;
const RAIL_MIN_WIDTH = 640;
const INFO_BESIDE_CHAT_MIN_WIDTH = 720;

function watchScreenOrientation(change: () => void) {
    const orientation = window.screen.orientation;
    orientation?.addEventListener('change', change);
    return () => orientation?.removeEventListener('change', change);
}

/** The keyboard can make a portrait viewport wider than it is tall, without rotating the display. */
function canUseLandscapeChat() {
    return !window.screen.orientation?.type?.startsWith('portrait');
}

/** Where the left view takes the screen's column, and how it hears that there is one. */
const ColumnSlotContext = createContext<{ slot: HTMLElement | null; onColumn: (present: boolean) => void }>({
    slot: null,
    onColumn: () => {},
});

/** A screen with a column on the left: the page stays here and its column goes to the left view. */
function MobileScreenLayout({ sidebar, children }: SidebarLayoutProps) {
    const { slot, onColumn } = use(ColumnSlotContext);

    useLayoutEffect(() => {
        onColumn(true);
        return () => onColumn(false);
    }, [onColumn]);

    return (
        <>
            {slot && createPortal(sidebar, slot)}
            {children}
        </>
    );
}

/** Whether something that goes away with a slide is still to be drawn: until the slide has ended. */
function useLinger(active: boolean): boolean {
    const [lingers, setLingers] = useState(active);

    useEffect(() => {
        if (active) {
            setLingers(true);
            return;
        }

        const timer = setTimeout(() => setLingers(false), SLIDE);
        return () => clearTimeout(timer);
    }, [active]);

    return active || lingers;
}

/**
 * The shell of a phone: the list of chats, the chat and the tools share a track. Narrow screens switch views with buttons or swipes. In a wider window the right rail opens tools
 * directly, Info can sit beside the chat, and a swipe over the chat still brings the list. The views draw the same screens the desktop shell does.
 */
export const MobileShell = observer(function MobileShell({ wideTouch = false }: { wideTouch?: boolean } = {}) {
    useAppLocale();
    const frame = useRef<HTMLDivElement>(null);
    const safeContent = useRef<HTMLDivElement>(null);
    const [safeWidth, setSafeWidth] = useState(0);
    useVisualViewportFrame(frame);
    const root = useRootStore();
    const { ui } = root;
    const landscapeChat = useSyncExternalStore(watchScreenOrientation, canUseLandscapeChat, () => true);
    const { available, open, tab } = useSidePanel();
    const [slot, setSlot] = useState<HTMLElement | null>(null);
    const [hasColumn, setHasColumn] = useState(false);
    const column = useMemo(() => ({ slot, onColumn: setHasColumn }), [slot]);
    const track = useRef<HTMLDivElement>(null);
    const toolTrack = useRef<HTMLDivElement>(null);
    const list = useRef<HTMLElement>(null);
    const toolBar = useRef<HTMLElement>(null);
    const shade = useRef<HTMLButtonElement>(null);
    const ready = root.phase === 'ready' && !root.isWebInitialLoading;
    // A space with nothing to list, or one that is out of reach, has no column. The way to the others is still there.
    const drawsFallback = ready && !hasColumn;
    const view: MobileView = ready && ui.chatListOpen ? 'list' : ready && open ? 'tools' : 'chat';
    const tabs = visiblePanelTabs(ui);
    const firstTool = tabs[0] ?? tab;
    const usableWidth = safeWidth || window.innerWidth;
    const sideNavigation = wideTouch && usableWidth >= RAIL_MIN_WIDTH && ready && available;
    const infoFitsBesideChat = sideNavigation && usableWidth >= INFO_BESIDE_CHAT_MIN_WIDTH;
    // Info keeps its place while the list is over both of them.
    const besideChat = infoFitsBesideChat && open && tab === 'info';
    // A phone's larger type and a short screen have no room for the words under the icons.
    const compactScreen = useCompactScreen();
    const labelledRail = railLabels.shown && !compactScreen;
    const [infoWidth, setInfoWidth] = useState(() => storedSidePanelWidth(browserStorage(), 'info'));

    useLayoutEffect(() => {
        const element = safeContent.current;
        if (!element) return;

        setSafeWidth(element.getBoundingClientRect().width);
        const observer = new ResizeObserver(([entry]) => setSafeWidth(entry.contentRect.width));
        observer.observe(element);
        return () => observer.disconnect();
    }, []);

    useLayoutEffect(() => ui.setMobileInfoBesideChat(infoFitsBesideChat), [infoFitsBesideChat, ui]);

    useShellServices();

    const showTab = (next: SidePanelTab) => root.selectedProjectUi?.openSidePanelTab(next);
    const show = (next: MobileView, tool = tab) => {
        const projectUi = root.selectedProjectUi;

        if (next === 'chat' || (next === 'list' && !besideChat)) projectUi?.closeSidePanel();
        ui.setChatListOpen(next === 'list');
        if (next === 'tools') projectUi?.openSidePanelTab(tool);
    };
    // What is left under the list is the chat, with Info if it still fits beside it: a screen that was turned under the list may have no room for it now.
    const closeList = () => (besideChat ? ui.setChatListOpen(false) : show('chat'));
    // The tools are places of the history; the list is over whichever place is on show.
    useBackLayer(view === 'list', closeList);
    const swipe = useViewSwipe(track, {
        // A tool that fills a wide view keeps the sideways gestures for its content.
        enabled: !sideNavigation || view !== 'tools' || besideChat,
        viewport: safeContent,
        view: besideChat && view === 'tools' ? 'chat' : view,
        shade,
        toolTrack,
        slideDuration: SLIDE,
        has: next => ready && (next !== 'tools' || (available && !sideNavigation)),
        offsetOf: of =>
            of === 'list' ? (list.current?.offsetWidth ?? 0) : of === 'tools' ? -(track.current?.offsetWidth ?? 0) : 0,
        onShow: next => (view === 'list' ? closeList() : show(next, firstTool)),
        tab,
        tabs,
        onShowTab: showTab,
    });
    // Keep the first pane on screen until a cancelled pull has slid shut.
    const previewsTools = useLinger(view === 'chat' && swipe.view === 'tools') && view === 'chat';
    const shownTab = previewsTools ? firstTool : tab;
    const drawsTools = (useLinger(view === 'tools' || besideChat) || previewsTools) && available;
    const mountedTabs = tabs.includes(shownTab)
        ? tabs.filter(candidate => candidate === shownTab || candidate === swipe.tab || candidate === swipe.leavingTab)
        : [shownTab];

    // Where the bar has no room for all of its items, the one on show is in sight with its neighbors.
    useLayoutEffect(() => {
        const bar = toolBar.current;
        const item = bar?.querySelector<HTMLElement>('[aria-current="page"]');
        if (bar && item && drawsTools) bar.scrollLeft = item.offsetLeft - (bar.clientWidth - item.offsetWidth) / 2;
    }, [shownTab, view, previewsTools, drawsTools, usableWidth]);

    const activeTabIndex = Math.max(0, tabs.indexOf(shownTab));
    const navigationItems = (showLabels: boolean) => (
        <>
            <RailItem
                label={m.desktop_conversation_chat()}
                icon={Message}
                size={14}
                showLabel={showLabels}
                current={view === 'chat' && !previewsTools}
                onPress={() => show('chat')}
            />
            <WaitingButton kind="tools" showLabel={showLabels} />
            <ActivePlaceProvider>
                <PanelTabItems
                    current={view === 'tools' || previewsTools ? shownTab : undefined}
                    showLabels={showLabels}
                    onPress={showTab}
                />
            </ActivePlaceProvider>
        </>
    );

    return (
        <div
            ref={frame}
            className={styles.shell}
            data-mobile-shell=""
            data-landscape-display={landscapeChat || undefined}
        >
            <div ref={safeContent} className={styles.safeContent} data-side-navigation={sideNavigation || undefined}>
                <div
                    ref={track}
                    className={styles.track}
                    data-view={view}
                    data-dragging={swipe.view !== undefined || undefined}
                    data-info-beside-chat={besideChat || undefined}
                    style={infoWidth ? ({ '--info-chosen-width': `${infoWidth}px` } as CSSProperties) : undefined}
                >
                    <aside
                        ref={list}
                        className={styles.list}
                        aria-label={m.desktop_settings_copy_chats()}
                        inert={view !== 'list'}
                    >
                        {ready && view === 'list' && <WaitingButton kind="list" />}
                        {drawsFallback && <SpaceSwitcher touch />}
                        <div ref={setSlot} className={styles.slot} />
                        {drawsFallback && (
                            <div className={styles.fallbackActions}>
                                <MobileUpdateButton />
                                <MobileListActions />
                            </div>
                        )}
                    </aside>

                    <main className={styles.chat} inert={view === 'list' || (view === 'tools' && !besideChat)}>
                        {ready && <ClientTrustNotice />}
                        <div className={styles.page} data-has-bar={ready || undefined}>
                            {ready && (
                                <ChatBar
                                    hasTools={available && !sideNavigation}
                                    hasWaiting={!sideNavigation}
                                    onShow={show}
                                />
                            )}
                            <ColumnSlotContext value={column}>
                                <ScreenLayoutContext value={MobileScreenLayout}>
                                    <Outlet />
                                </ScreenLayoutContext>
                            </ColumnSlotContext>
                        </div>
                    </main>
                    {besideChat && (
                        <InfoEdge
                            inert={view === 'list'}
                            onResize={setInfoWidth}
                            onResizeEnd={width => {
                                setInfoWidth(width);
                                writeSidePanelWidth(browserStorage(), width, 'info');
                            }}
                        />
                    )}
                    <button
                        ref={shade}
                        type="button"
                        className={styles.scrim}
                        aria-label={m.desktop_conversation_chat()}
                        inert={view !== 'list'}
                        onClick={closeList}
                    />

                    <section
                        className={styles.tools}
                        aria-label={m.desktop_conversation_tools()}
                        inert={view !== 'tools'}
                    >
                        {drawsTools && (
                            <>
                                <div className={styles.tool}>
                                    <div
                                        ref={toolTrack}
                                        className={styles.toolTrack}
                                        style={{ '--tab-index': activeTabIndex } as CSSProperties}
                                        data-tool-track=""
                                        data-dragging={swipe.tab !== undefined || undefined}
                                        data-sliding={swipe.tabSliding || undefined}
                                    >
                                        {mountedTabs.map(panelTab => (
                                            <div
                                                key={panelTab}
                                                className={styles.toolPane}
                                                style={{ left: `${Math.max(0, tabs.indexOf(panelTab)) * 100}%` }}
                                                data-tool-pane={panelTab}
                                                inert={panelTab !== shownTab}
                                            >
                                                <SidePanelContent tab={panelTab} />
                                            </div>
                                        ))}
                                    </div>
                                </div>
                                {!sideNavigation && (
                                    <nav
                                        ref={toolBar}
                                        className={styles.toolBar}
                                        aria-label={m.desktop_conversation_tools()}
                                    >
                                        {navigationItems(true)}
                                    </nav>
                                )}
                            </>
                        )}
                    </section>
                </div>
                {sideNavigation && (
                    <nav
                        className={styles.toolRail}
                        aria-label={m.desktop_conversation_tools()}
                        data-labelled={labelledRail || undefined}
                    >
                        <div className={styles.toolRailItems}>{navigationItems(labelledRail)}</div>
                        <RailItem
                            className={styles.railSettings}
                            label="Settings"
                            ariaLabel={m.desktop_settings_command_open_settings()}
                            icon={Settings}
                            size={16}
                            showLabel={labelledRail}
                            current={ui.settingsOpen}
                            accent
                            tooltipPlacement="left"
                            onPress={() => ui.openSettings()}
                        />
                    </nav>
                )}
            </div>
            <ShellOverlays />
        </div>
    );
});

/** The two buttons over the top corners of the chat. The title of the conversation is between them. */
const ChatBar = observer(function ChatBar({
    hasTools,
    hasWaiting,
    onShow,
}: {
    hasTools: boolean;
    /** The rail at the side has the button otherwise. */
    hasWaiting: boolean;
    onShow: (view: MobileView) => void;
}) {
    const root = useRootStore();
    const { activity, selectedProjectId } = root;
    const showsWaiting = hasWaiting && waitingTotal(root) > 0;
    // The page of a new chat has no title, so the limits of the provider picked there stand in the bar itself.
    const draftEngine = selectedProjectId ? composerEngine(newChatDraftKey(selectedProjectId)) : undefined;
    const spaces = activity.status === 'ready' ? activity.spaces : [];

    return (
        <>
            <div className={styles.toList}>
                <Button
                    variant="filling"
                    size="sm"
                    iconOnly
                    aria-label={m.desktop_settings_copy_chats()}
                    onPress={() => onShow('list')}
                >
                    <LeftSidebar />
                </Button>
                <span className={styles.activity}>
                    <ActivityIndicator
                        working={false}
                        unread={spaces.some(space => space.unread)}
                        attention={!showsWaiting && spaces.some(space => space.attention)}
                    />
                </span>
            </div>
            {showsWaiting && <WaitingButton kind="bar" />}
            {draftEngine && (
                <div className={styles.usage}>
                    <ChatUsageStatus engine={draftEngine} />
                </div>
            )}
            {hasTools && (
                <div className={styles.toTools}>
                    <Button
                        variant="filling"
                        size="sm"
                        iconOnly
                        aria-label={m.desktop_conversation_tools()}
                        onPress={() => onShow('tools')}
                    >
                        <RightSidebar />
                    </Button>
                </div>
            )}
        </>
    );
});
