import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Settings } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';

import { useRootStore } from '../../stores';
import { SearchButton } from '../SearchButton';

export const MobileListActions = observer(function MobileListActions() {
    const root = useRootStore();

    return (
        <>
            {root.projectScreenReady && root.hasActivePlace && <SearchButton size="md" />}
            <Button
                variant="filling"
                size="md"
                iconOnly
                aria-label={m.desktop_settings_command_open_settings()}
                data-mobile-list-settings
                onPress={() => root.ui.openSettings()}
            >
                <Settings aria-hidden />
            </Button>
        </>
    );
});
