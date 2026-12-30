import { Button } from '@clowdy/components/Button';
import { Separator } from '@clowdy/components/Separator';
import * as m from '@clowdy/i18n/messages';
import { ChevronLeft, ChevronRight } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';

import { SpaceSwitcher } from '../features/agents/SpaceSwitcher';
import { spaceSwitcher } from '../features/agents/spaceSwitcherPreference';
import { ClientTrustNotice } from '../features/backends/ClientTrustNotice';
import { notificationPreferences } from '../features/notifications/notificationPreferences';
import { CornerMascot } from '../features/sidePanel/CornerMascot';
import { PanelIcon } from '../features/sidePanel/PanelIcon';
import { commandTooltip } from '../hotkeys';
import { useRootStore } from '../stores';
import { ActivityStatus } from './ActivityStatus';
import { SearchButton } from './SearchButton';
import styles from './TitleBand.module.css';
import { UsageStatus } from './UsageStatus';

/**
 * The band over the top edge of the window, as wide as the window is up to the side panel's rail, which is as tall as the window and has the panel's button at its top.
 * On macOS the traffic lights sit at the left, then come back and forward; on Windows the caption buttons sit at the right, over the rail and a part of the band, and the
 * band leaves room for that part, with the mascot before Back. Search, optional space tabs and agent activity follow navigation; usage sits at the right edge.
 */
export const TitleBand = observer(function TitleBand({
    showMascot = false,
    chatsCollapsible = false,
    chatsOpen = false,
    onToggleChats,
}: {
    showMascot?: boolean;
    chatsCollapsible?: boolean;
    chatsOpen?: boolean;
    onToggleChats?: () => void;
}) {
    const root = useRootStore();
    const { history } = root;

    return (
        <>
            <header className={styles.band} data-mascot-chrome="">
                {root.phase === 'ready' && (
                    <>
                        <div className={styles.history}>
                            {showMascot && <CornerMascot placement="title" />}
                            {chatsCollapsible && (
                                <Button
                                    variant="filling"
                                    size="sm"
                                    iconOnly
                                    aria-label={m.desktop_settings_copy_chats()}
                                    aria-expanded={chatsOpen}
                                    onPress={onToggleChats}
                                >
                                    <PanelIcon state="small" className={styles.listIcon} />
                                </Button>
                            )}
                            <Button
                                variant="filling"
                                size="sm"
                                iconOnly
                                aria-label={m.desktop_settings_copy_back()}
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
                                aria-label={m.desktop_settings_copy_forward()}
                                tooltip={commandTooltip('Forward', 'nav.forward') ?? 'Forward'}
                                tooltipPlacement="bottom"
                                isDisabled={!history.canGoForward}
                                onPress={() => history.forward()}
                            >
                                <ChevronRight />
                            </Button>
                            {root.projectScreenReady && root.hasActivePlace && <SearchButton />}
                        </div>
                        {spaceSwitcher.mode === 'tabs' && (
                            <>
                                <Separator orientation="vertical" spacing="xs" className={styles.separator} />
                                <SpaceSwitcher />
                            </>
                        )}
                        {notificationPreferences.effectiveIndicator() === 'header' && <ActivityStatus />}
                        <div className={styles.end}>
                            <UsageStatus />
                        </div>
                    </>
                )}
            </header>
            {root.phase === 'ready' && <ClientTrustNotice />}
        </>
    );
});
