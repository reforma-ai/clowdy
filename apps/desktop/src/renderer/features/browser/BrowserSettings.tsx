import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { dismissBrowserImportOffer } from './browserImportOffer';
import { browserPreference } from './browserPreference';

import type { BrowserImportProfile, BrowserImportResult } from '../../../shared/browser';

function resultMessage(result: BrowserImportResult): string {
    if (result.ok) {
        const cookies = `Imported ${result.imported} cookies${result.skipped ? `, skipped ${result.skipped}` : ''}`;
        const storage = result.siteStorage;
        if (!storage) return cookies;
        if (storage.status === 'closeTabs')
            return `${cookies}. Close all browser tabs and popups, then import again to include site storage.`;
        if (storage.status === 'failed') return `${cookies}. Couldn’t finish importing site storage.`;
        const skipped =
            storage.skipped || storage.skippedOrigins
                ? `; skipped ${storage.skipped} entries and ${storage.skippedOrigins} sites`
                : '';
        return `${cookies}. Imported ${storage.imported} site-storage entries${skipped}.`;
    }
    switch (result.reason) {
        case 'needsFullDiskAccess':
            return 'Allow Clowdy Full Disk Access in macOS settings, then try again';
        case 'needsKeychainApproval':
            return 'Allow access to the browser’s keychain when prompted, then try again';
        case 'unsupportedPlatform':
            return 'This browser cannot be imported on this system';
        case 'unavailable':
            return 'The selected browser profile is no longer available';
        case 'saveFailed':
            return `Imported ${result.imported} cookies, but couldn’t save them for the next launch`;
        case 'busy':
            return 'Browser is busy, try again';
        default:
            return 'Couldn’t read browser data. Make sure the profile is available, then try again.';
    }
}

export const BrowserSettings = observer(function BrowserSettings() {
    const bridge = window.desktop?.browser;
    const [profiles, setProfiles] = useState<BrowserImportProfile[] | null>(null);
    const [selected, setSelected] = useState<string | null>(null);
    const [pending, setPending] = useState(false);
    const [message, setMessage] = useState<string>();
    return (
        <SettingsLayout.Page description="Choose where links open and import browser data">
            <SettingsLayout.Section title="Links">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Open links in Clowdy"
                        description="Open links in the browser panel instead of your system browser"
                    >
                        <Switch
                            size="sm"
                            isSelected={browserPreference.internal}
                            onChange={value => browserPreference.setInternal(value)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <SettingsLayout.Section
                title="Import browser data"
                description="Import cookies and supported site storage on this computer. Close the source browser and all Clowdy browser tabs and popups first. Chromium site storage is limited to visited sites; some data cannot be imported. Existing cookies may be replaced, and some sites may still ask you to sign in."
            >
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title="Find browser profiles"
                        description={
                            profiles === null && message ? (
                                <span role="status">{message}</span>
                            ) : window.desktop?.platform === 'win32' ? (
                                'Firefox is supported on Windows; Chromium cookies may be protected by Windows'
                            ) : (
                                'Chrome, Dia, Firefox, Safari and other supported browsers'
                            )
                        }
                    >
                        <Button
                            size="sm"
                            variant="filling"
                            color="secondary"
                            isDisabled={!bridge || pending}
                            isPending={pending && profiles === null}
                            onPress={() => {
                                if (!bridge) return;
                                setPending(true);
                                setMessage(undefined);
                                void bridge
                                    .importSources()
                                    .then(found => {
                                        setProfiles(found);
                                        setSelected(found[0]?.id ?? null);
                                    })
                                    .catch(() => setMessage('Couldn’t find browser profiles'))
                                    .finally(() => setPending(false));
                            }}
                        >
                            Find browsers
                        </Button>
                    </SettingsLayout.Row>
                    {profiles !== null && (
                        <SettingsLayout.Row
                            title="Browser profile"
                            description={
                                profiles.length === 0
                                    ? 'No supported profiles found'
                                    : window.desktop?.platform === 'win32'
                                      ? 'Chromium cookies may be protected by Windows'
                                      : 'Some browsers may ask for Keychain or Full Disk Access'
                            }
                            controlWidth="14rem"
                        >
                            <Select
                                size="sm"
                                items={profiles}
                                selectedKey={selected}
                                isDisabled={profiles.length === 0 || pending}
                                placeholder="Choose a profile"
                                onSelectionChange={(key: unknown) => setSelected(typeof key === 'string' ? key : null)}
                            >
                                {profile => (
                                    <ListBoxItem id={profile.id} text={`${profile.browser} — ${profile.profile}`} />
                                )}
                            </Select>
                        </SettingsLayout.Row>
                    )}
                    {profiles !== null && (
                        <SettingsLayout.Row
                            title="Import data"
                            description={message && <span role="status">{message}</span>}
                        >
                            <Button
                                size="sm"
                                variant="filling"
                                color="primary"
                                isDisabled={!bridge || !selected || pending}
                                isPending={pending}
                                onPress={() => {
                                    if (!bridge || !selected) return;
                                    setPending(true);
                                    setMessage(undefined);
                                    void bridge
                                        .importData(selected)
                                        .then(result => {
                                            if (
                                                result.ok &&
                                                (result.imported > 0 || (result.siteStorage?.imported ?? 0) > 0) &&
                                                (!result.siteStorage || result.siteStorage.status === 'complete')
                                            )
                                                dismissBrowserImportOffer();
                                            setMessage(resultMessage(result));
                                        })
                                        .catch(() => setMessage('Couldn’t import browser data'))
                                        .finally(() => setPending(false));
                                }}
                            >
                                Import data
                            </Button>
                        </SettingsLayout.Row>
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});
