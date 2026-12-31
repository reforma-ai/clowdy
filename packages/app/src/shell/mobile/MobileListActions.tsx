import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Download, Settings } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';

import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { useRootStore } from '../../stores';
import { SearchButton } from '../SearchButton';
import styles from './MobileShell.module.css';

/** Search, app updates and Settings, under the list of chats on a phone. */
export const MobileListActions = observer(function MobileListActions() {
    const root = useRootStore();
    const version = getMobilePlatformHooks().appUpdates?.availableVersion;
    const updateLabel = version ? m.desktop_settings_mobile_update_available({ version }) : undefined;

    return (
        <>
            {root.projectScreenReady && root.hasActivePlace && <SearchButton size="md" />}
            {updateLabel && (
                <Button
                    variant="filled"
                    color="primary"
                    size="md"
                    iconOnly
                    aria-label={updateLabel}
                    tooltip={updateLabel}
                    onPress={() => root.ui.openSettings('about')}
                >
                    <Download aria-hidden />
                </Button>
            )}
            <Button
                className={styles.listSettings}
                variant="filling"
                size="md"
                iconOnly
                aria-label={m.desktop_settings_command_open_settings()}
                onPress={() => root.ui.openSettings()}
            >
                <Settings aria-hidden />
            </Button>
        </>
    );
});
