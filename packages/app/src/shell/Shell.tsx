import { useAppLocale } from '@clowdy/i18n/react';
import { cn, useMediaQuery } from '@clowdy/lib';
import { useBackLayer } from '@clowdy/lib/backLayers';
import { useVisualViewportFrame } from '@clowdy/lib/visualViewport';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useRef } from 'react';

import { SpaceSwitcher } from '../features/agents/SpaceSwitcher';
import { spaceSwitcher } from '../features/agents/spaceSwitcherPreference';
import { FloatingSideChats } from '../features/sideChats/FloatingSideChats';
import {
    ActivePlaceProvider,
    SidePanelLayout,
    SidePanelRail,
    useSidePanel,
    useWindowFitsHalf,
} from '../features/sidePanel';
import { railLabels } from '../features/sidePanel/railLabelsPreference';
import { SidebarOverlayContext } from '../shared/SidebarWidthContext';
import { useRootStore } from '../stores';
import { FirstSpaceOffer } from './FirstSpaceOffer';
import { Outlet } from './Outlet';
import styles from './Shell.module.css';
import { ShellOverlays } from './ShellOverlays';
import { TitleBand } from './TitleBand';
import { useShellServices } from './useShellServices';

/**
 * The right rail spans the window beside the title band and workspace. The optional vertical space switcher sits below the title band.
 */
export const Shell = observer(function Shell() {
    useAppLocale();
    const root = useRootStore();
    const panel = useSidePanel();
    const frame = useRef<HTMLDivElement>(null);
    useVisualViewportFrame(frame);
    const narrow = useMediaQuery('(max-width: 959px)');
    const listOpen = narrow && root.ui.chatListOpen;
    const prevListOpen = useRef(listOpen);
    const prevPanelOpen = useRef(panel.open);
    const overlay = useMemo(
        () => ({ narrow, open: listOpen, close: () => root.ui.setChatListOpen(false) }),
        [narrow, listOpen, root]
    );
    useBackLayer(listOpen, overlay.close);
    useEffect(() => {
        root.ui.setChatListOpen(false);
    }, [narrow, root]);
    useEffect(() => {
        const listOpened = !prevListOpen.current && listOpen;
        const panelOpened = !prevPanelOpen.current && panel.open;
        prevListOpen.current = listOpen;
        prevPanelOpen.current = panel.open;
        if (!narrow) return;
        // On narrow tablet portrait, keep the overlay chat list and side panel mutually exclusive so the scrim always covers the full workspace.
        if (listOpened && panel.open) root.selectedProjectUi?.closeSidePanel();
        else if (panelOpened && listOpen) root.ui.setChatListOpen(false);
    }, [narrow, listOpen, panel.open, root]);
    useEffect(() => {
        if (!listOpen) return;
        const escape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            overlay.close();
        };
        window.addEventListener('keydown', escape);
        return () => window.removeEventListener('keydown', escape);
    }, [listOpen, overlay]);
    const mascotInTitleBand = window.desktop?.platform === 'win32';
    const hasLeadingRail = spaceSwitcher.mode === 'rail';

    useWindowFitsHalf();
    useShellServices();

    const shellReady = root.phase === 'ready' && !root.isWebInitialLoading;
    const reserveRails = !root.isWebPage && !shellReady;
    const showLeadingRail = panel.railShown && hasLeadingRail;

    return (
        <div ref={frame} className={styles.shell} data-side-rail-shown={panel.railShown || undefined}>
            <div className={styles.window} data-side-rail-compact={!railLabels.shown || undefined}>
                {(!root.isWebPage || shellReady) && (
                    <TitleBand
                        showMascot={mascotInTitleBand}
                        chatsCollapsible={narrow}
                        chatsOpen={listOpen}
                        onToggleChats={() => {
                            if (!listOpen) root.selectedProjectUi?.closeSidePanel();
                            root.ui.setChatListOpen(!listOpen);
                        }}
                    />
                )}
                <div className={styles.body} data-leading-rail={showLeadingRail || undefined}>
                    {showLeadingRail && (
                        <div className={styles.leadingRail}>
                            <SpaceSwitcher vertical />
                        </div>
                    )}
                    <SidebarOverlayContext value={overlay}>
                        <SidePanelLayout hasLeadingRail={showLeadingRail} sidebarOverlay={narrow}>
                            <main
                                className={cn(
                                    styles.outlet,
                                    !shellReady && styles.bare,
                                    panel.open && styles.beside,
                                    panel.expanded && styles.covered
                                )}
                                data-reserve-rails={reserveRails || undefined}
                                data-leading-rail-reserved={(reserveRails && hasLeadingRail) || undefined}
                            >
                                <FirstSpaceOffer />
                                <Outlet />
                            </main>
                        </SidePanelLayout>
                    </SidebarOverlayContext>
                </div>
            </div>
            <ActivePlaceProvider>
                <SidePanelRail showMascot={!mascotInTitleBand} />
                <FloatingSideChats />
            </ActivePlaceProvider>
            <ShellOverlays />
        </div>
    );
});
