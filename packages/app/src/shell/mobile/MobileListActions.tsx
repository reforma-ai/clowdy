import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Settings } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';

import { useRootStore } from '../../stores';
import { SearchButton } from '../SearchButton';

/** Search and Settings, under the list of chats on a phone, in a thumb's reach. */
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
                onPress={() => root.ui.openSettings()}
            >
                <Settings aria-hidden />
            </Button>
        </>
    );
});
