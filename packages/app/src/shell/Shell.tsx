import { useAppLocale } from '@clowdy/i18n/react';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';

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
    const mascotInTitleBand = window.desktop?.platform === 'win32';
    const hasLeadingRail = spaceSwitcher.mode === 'rail';

    useWindowFitsHalf();
    useShellServices();

    const shellReady = root.phase === 'ready' && !root.isWebInitialLoading;
    const reserveRails = !root.cloudOnly && !shellReady;
    const showLeadingRail = panel.railShown && hasLeadingRail;

    return (
        <div className={styles.shell} data-side-rail-shown={panel.railShown || undefined}>
            <div className={styles.window} data-side-rail-compact={!railLabels.shown || undefined}>
                {(!root.cloudOnly || shellReady) && <TitleBand showMascot={mascotInTitleBand} />}
                <div className={styles.body} data-leading-rail={showLeadingRail || undefined}>
                    {showLeadingRail && (
                        <div className={styles.leadingRail}>
                            <SpaceSwitcher vertical />
                        </div>
                    )}
                    <SidePanelLayout hasLeadingRail={showLeadingRail}>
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
