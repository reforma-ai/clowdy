import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Download, Settings } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';

import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { useRootStore } from '../../stores';
import { SearchButton } from '../SearchButton';
import styles from './MobileShell.module.css';

/** A new version of the app, at the start of the row under the list of chats on a phone. It is there only while there is one. */
export const MobileUpdateButton = observer(function MobileUpdateButton() {
    const root = useRootStore();
    const version = getMobilePlatformHooks().appUpdates?.availableVersion;
    if (!version) return null;
    const label = m.desktop_settings_mobile_update_available({ version });

    return (
        <Button
            className={styles.listUpdate}
            variant="filled"
            color="primary"
            size="md"
            iconOnly
            aria-label={label}
            tooltip={label}
            onPress={() => root.ui.openSettings('about')}
        >
            <Download aria-hidden />
        </Button>
    );
});

/** Search and Settings, at the end of that row. */
export const MobileListActions = observer(function MobileListActions() {
    const root = useRootStore();

    return (
        <>
            {root.projectScreenReady && root.hasActivePlace && <SearchButton size="md" />}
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
