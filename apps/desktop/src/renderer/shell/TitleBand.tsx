import { Button } from '@clowdy/components/Button';
import { ChevronLeft, ChevronRight } from '@clowdy/icons/16';

import { notificationPreferences } from '../features/notifications/notificationPreferences';
import { RemoteIndicator } from '../features/remote';
import { commandTooltip } from '../hotkeys';
import { useRootStore } from '../stores';
import { ActivityStatus } from './ActivityStatus';
import { SearchButton } from './SearchButton';
import styles from './TitleBand.module.css';
import { UsageStatus } from './UsageStatus';

/**
 * The 44px band over the top edge of the window, as wide as the window is up to the side panel's rail, which is as tall as the window and has the panel's button at its top.
 * On macOS the traffic lights sit at the left, then come back and forward; on Windows the caption buttons sit at the right, over the rail and a part of the band, and the
 * band leaves room for that part. The page draws neither. The middle holds the search button (the palette's entry, as long as a project's screen is in use), and the right edge
 * the usage status (a badge for each provider that can be used). While the window works on a remote environment, the history is followed by its indicator.
 */
export function TitleBand() {
    const root = useRootStore();
    const { history } = root;

    return (
        <header className={styles.band} data-mascot-chrome="">
            {root.phase === 'ready' && (
                <>
                    <div className={styles.history}>
                        <Button
                            variant="filling"
                            size="sm"
                            iconOnly
                            aria-label="Back"
                            tooltip={commandTooltip('Back', 'nav.back') ?? 'Back'}
                            tooltipPlacement="bottom"
                            isDisabled={!history.canGoBack}
                            onPress={() => history.back()}
                        >
                            <ChevronLeft />
                        </Button>
                        <Button
                            variant="filling"
                            size="sm"
                            iconOnly
                            aria-label="Forward"
                            tooltip={commandTooltip('Forward', 'nav.forward') ?? 'Forward'}
                            tooltipPlacement="bottom"
                            isDisabled={!history.canGoForward}
                            onPress={() => history.forward()}
                        >
                            <ChevronRight />
                        </Button>
                        {notificationPreferences.indicator === 'header' && <ActivityStatus />}
                        <RemoteIndicator />
                    </div>
                    <div className={styles.center}>{root.showsProjectScreen && <SearchButton />}</div>
                    <div className={styles.end}>
                        <UsageStatus />
                    </div>
                </>
            )}
        </header>
    );
}
