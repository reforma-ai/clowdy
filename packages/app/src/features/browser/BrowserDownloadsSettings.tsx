import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { browserDownloadPreference } from './browserDownloadPreference';

/** Where the browser saves downloads, or whether it asks each time. Not shown where the shell cannot save them anywhere else. */
export const BrowserDownloadsSettings = observer(function BrowserDownloadsSettings() {
    const desktop = window.desktop;
    if (!desktop?.browser?.setDownloads) return null;

    const change = async () => {
        try {
            const [directory] = await desktop.chooseDirectories();
            if (directory) browserDownloadPreference.setDirectory(directory);
        } catch {
            toast.error({ message: m.desktop_connections_couldn_t_choose_a_folder() });
        }
    };

    return (
        <SettingsLayout.Section title={m.desktop_connections_downloads()} searchId="browser.downloads">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    searchId="browser.downloads-location"
                    title={m.desktop_connections_location()}
                    description={
                        browserDownloadPreference.directory ??
                        browserDownloadPreference.savedIn ??
                        m.desktop_connections_downloads()
                    }
                >
                    <Button size="sm" variant="ghost" color="secondary" onPress={() => void change()}>
                        {m.desktop_connections_change()}
                    </Button>
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    searchId="browser.ask-where-to-save"
                    title={m.desktop_connections_ask_where_to_save_downloads()}
                    description={m.desktop_connections_choose_a_place_for_each_file_instead_of_saving_it_in_the_folder_above()}
                >
                    <Switch
                        size="sm"
                        aria-label={m.desktop_connections_ask_where_to_save_downloads()}
                        isSelected={browserDownloadPreference.askWhere}
                        onChange={value => browserDownloadPreference.setAskWhere(value)}
                    />
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});
