import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Search } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { openQuickSearch, QUICK_SEARCH_COMMAND } from '../features/quickSearch';
import { commandTooltip } from '../hotkeys';
import { useRootStore } from '../stores';

/** Opens the quick search palette from the title band. It stays in its place, but unavailable, while Settings is over the project's screen, so the band does not shift. */
export const SearchButton = observer(function SearchButton() {
    const root = useRootStore();

    return (
        <Button
            variant="filling"
            size="sm"
            iconOnly
            aria-label={m.desktop_settings_copy_search()}
            tooltip={commandTooltip('Search', QUICK_SEARCH_COMMAND) ?? 'Search'}
            tooltipPlacement="bottom"
            isDisabled={!root.showsProjectScreen}
            onPress={() => openQuickSearch(root)}
        >
            <Search aria-hidden />
        </Button>
    );
});
