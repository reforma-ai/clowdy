import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Search } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { openQuickSearch, QUICK_SEARCH_COMMAND } from '../features/quickSearch';
import { commandTooltip } from '../hotkeys';
import { useRootStore } from '../stores';

/** Opens the quick search palette and keeps its place while Settings is open. */
export const SearchButton = observer(function SearchButton({ size = 'sm' }: { size?: 'sm' | 'md' }) {
    const root = useRootStore();

    return (
        <Button
            variant="filling"
            size={size}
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
