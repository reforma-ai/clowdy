import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';

import { canClearBrowsingData, openClearBrowsingData } from './ClearBrowsingDataDialog';

/** The way to delete what the browser stored. Not shown where the shell cannot do it. */
export function BrowserDataSettings() {
    if (!canClearBrowsingData()) return null;

    return (
        <SettingsLayout.Section title="Browsing data">
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title="Clear browsing data"
                    description="Delete the cookies, site data and cached files of the browser"
                >
                    <Button size="sm" variant="ghost" color="secondary" onPress={openClearBrowsingData}>
                        Clear
                    </Button>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}
