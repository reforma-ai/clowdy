import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';

import { canClearBrowsingData, openClearBrowsingData } from './ClearBrowsingDataDialog';

/** The way to delete what the browser stored. Not shown where the shell cannot do it. */
export function BrowserDataSettings() {
    if (!canClearBrowsingData()) return null;

    return (
        <SettingsLayout.Section title={m.desktop_connections_browsing_data()} searchId="browser.data">
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    searchId="browser.clear-data"
                    title={m.desktop_connections_clear_browsing_data()}
                    description={m.desktop_connections_delete_the_cookies_site_data_and_cached_files_of_the_browser()}
                >
                    <Button size="sm" variant="ghost" color="secondary" onPress={openClearBrowsingData}>
                        {m.common_clear()}
                    </Button>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}
