import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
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
            toast.error({ message: 'Couldn’t choose a folder' });
        }
    };

    return (
        <SettingsLayout.Section title="Downloads">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    title="Location"
                    description={
                        browserDownloadPreference.directory ?? browserDownloadPreference.savedIn ?? 'Downloads'
                    }
                >
                    <Button size="sm" variant="ghost" color="secondary" onPress={() => void change()}>
                        Change
                    </Button>
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    title="Ask where to save downloads"
                    description="Choose a place for each file instead of saving it in the folder above"
                >
                    <Switch
                        size="sm"
                        aria-label="Ask where to save downloads"
                        isSelected={browserDownloadPreference.askWhere}
                        onChange={value => browserDownloadPreference.setAskWhere(value)}
                    />
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});
