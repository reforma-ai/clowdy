import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import { Globe } from '@clowdy/icons/14';
import {
    BrowserArc,
    BrowserBrave,
    BrowserChrome,
    BrowserChromium,
    BrowserEdge,
    BrowserFirefox,
    BrowserOpera,
    BrowserSafari,
    BrowserVivaldi,
} from '@clowdy/icons/assets';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../stores';
import diaIcon from './assets/dia.png';
import styles from './BrowserSettings.module.css';
import { dismissBrowserImportOffer } from './browserImportOffer';
import { browserPreference } from './browserPreference';

import type { BrowserSettings as BrowserSettingsValue, BrowserSiteAccess } from '@clowdy/protocol';
import type { BrowserImportProfile, BrowserImportResult } from '../../../shared/browser';

const SITE_ACCESS: { id: BrowserSiteAccess; label: string }[] = [
    { id: 'ask', label: 'Ask once per site' },
    { id: 'allow', label: 'Allow all sites' },
];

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

const browserIcons = {
    Arc: BrowserArc,
    Brave: BrowserBrave,
    Chromium: BrowserChromium,
    Vivaldi: BrowserVivaldi,
    'Google Chrome': BrowserChrome,
    'Microsoft Edge': BrowserEdge,
    Firefox: BrowserFirefox,
    Opera: BrowserOpera,
    Safari: BrowserSafari,
} as Record<string, typeof BrowserChrome>;

export const BrowserSettings = observer(function BrowserSettings() {
    const { transport, ui } = useRootStore();
    const [siteSettings, setSiteSettings] = useState<BrowserSettingsValue>();
    const [siteSaving, setSiteSaving] = useState(false);
    const [siteError, setSiteError] = useState<'load' | 'unknown'>();
    const siteGeneration = useRef(0);
    useEffect(() => {
        const generation = ++siteGeneration.current;
        let active = true;
        setSiteSettings(undefined);
        setSiteError(undefined);
        setSiteSaving(false);
        void transport.getBrowserSettings().then(
            settings => {
                if (active) setSiteSettings(settings);
            },
            () => {
                if (active) setSiteError('load');
            }
        );
        return () => {
            active = false;
            if (siteGeneration.current === generation) siteGeneration.current++;
        };
    }, [transport]);
    const bridge = window.desktop?.browser;
    const [profiles, setProfiles] = useState<BrowserImportProfile[] | null>(null);
    const [selected, setSelected] = useState<Record<string, string>>({});
    const [pending, setPending] = useState<string | null>(null);
    const [imported, setImported] = useState<Set<string>>(() => new Set());
    const [error, setError] = useState<string>();

    useEffect(() => {
        if (!bridge) {
            setError('Browser import is available in the desktop app');
            return;
        }
        let active = true;
        void bridge.importSources().then(
            found => {
                if (active) setProfiles(found);
            },
            () => {
                if (active) setError('Couldn’t find browser profiles');
            }
        );
        return () => {
            active = false;
        };
    }, [bridge]);

    const groups = new Map<string, BrowserImportProfile[]>();
    for (const profile of profiles ?? []) {
        const group = groups.get(profile.browser) ?? [];
        group.push(profile);
        groups.set(profile.browser, group);
    }

    return (
        <SettingsLayout.Page description="Choose where links open and import browser data">
            <SettingsLayout.Section title="Agent access">
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Site access"
                        description={
                            siteError
                                ? siteError === 'load'
                                    ? 'Could not load browser settings'
                                    : 'Could not confirm site access'
                                : 'Choose when agents need approval to use a site'
                        }
                    >
                        <Select
                            size="sm"
                            aria-label="Site access"
                            items={SITE_ACCESS}
                            selectedKey={siteSettings?.siteAccess ?? null}
                            isDisabled={!siteSettings || siteSaving}
                            onSelectionChange={(key: unknown) => {
                                const choice = SITE_ACCESS.find(option => option.id === key);
                                if (!choice || !siteSettings) return;
                                const generation = siteGeneration.current;
                                setSiteSaving(true);
                                void transport
                                    .setBrowserSiteAccess(choice.id, siteSettings.revision)
                                    .then(
                                        settings => {
                                            if (siteGeneration.current === generation) setSiteSettings(settings);
                                        },
                                        async () => {
                                            if (siteGeneration.current !== generation) return;
                                            toast.error({ message: 'Could not confirm site access' });
                                            try {
                                                const settings = await transport.getBrowserSettings();
                                                if (siteGeneration.current === generation) {
                                                    setSiteSettings(settings);
                                                    setSiteError(undefined);
                                                }
                                            } catch {
                                                if (siteGeneration.current === generation) {
                                                    setSiteSettings(undefined);
                                                    setSiteError('unknown');
                                                }
                                            }
                                        }
                                    )
                                    .finally(() => {
                                        if (siteGeneration.current === generation) setSiteSaving(false);
                                    });
                            }}
                        >
                            {option => <ListBoxItem id={option.id} text={option.label} />}
                        </Select>
                        {siteError && (
                            <Button
                                size="sm"
                                variant="ghost"
                                isDisabled={siteSaving}
                                onPress={() => {
                                    const generation = siteGeneration.current;
                                    setSiteSaving(true);
                                    void transport
                                        .getBrowserSettings()
                                        .then(
                                            settings => {
                                                if (siteGeneration.current === generation) {
                                                    setSiteSettings(settings);
                                                    setSiteError(undefined);
                                                }
                                            },
                                            () => {
                                                if (siteGeneration.current === generation) setSiteError('load');
                                            }
                                        )
                                        .finally(() => {
                                            if (siteGeneration.current === generation) setSiteSaving(false);
                                        });
                                }}
                            >
                                Retry
                            </Button>
                        )}
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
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
                {window.desktop?.platform === 'darwin' && (
                    <Button size="sm" variant="ghost" onPress={() => ui.showSettingsPage('system-access')}>
                        Safari import access
                    </Button>
                )}
                {error ? (
                    <p role="status">{error}</p>
                ) : profiles === null ? (
                    <div className={styles.loading} role="status">
                        <Spinner size="sm" /> Finding browsers
                    </div>
                ) : profiles.length === 0 ? (
                    <p role="status">No supported browsers found</p>
                ) : (
                    <SettingsLayout.Card divided>
                        {[...groups].map(([browser, options]) => {
                            const profile = selected[browser] ?? options[0]!.id;
                            const Icon = browserIcons[browser];
                            const done = imported.has(profile);
                            return (
                                <SettingsLayout.Row
                                    key={browser}
                                    title={
                                        <span className={styles.browser}>
                                            {browser === 'Dia' ? (
                                                <img className={styles.icon} src={diaIcon} alt="" />
                                            ) : Icon ? (
                                                <Icon size={20} />
                                            ) : (
                                                <Globe />
                                            )}{' '}
                                            {browser}
                                        </span>
                                    }
                                >
                                    <div className={styles.actions}>
                                        {options.length > 1 && (
                                            <Select
                                                size="sm"
                                                aria-label={`${browser} profile`}
                                                items={options}
                                                selectedKey={profile}
                                                isDisabled={pending !== null}
                                                onSelectionChange={(key: unknown) => {
                                                    if (typeof key === 'string')
                                                        setSelected(current => ({ ...current, [browser]: key }));
                                                }}
                                            >
                                                {option => <ListBoxItem id={option.id} text={option.profile} />}
                                            </Select>
                                        )}
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            color="secondary"
                                            aria-label={`${done ? 'Imported' : 'Import'} ${browser}`}
                                            isDisabled={!bridge || pending !== null || done}
                                            isPending={pending === profile}
                                            onPress={() => {
                                                if (!bridge || pending) return;
                                                setPending(profile);
                                                void bridge
                                                    .importData(profile)
                                                    .then(result => {
                                                        const complete =
                                                            result.ok &&
                                                            (!result.siteStorage ||
                                                                result.siteStorage.status === 'complete');
                                                        if (complete) {
                                                            setImported(current => new Set(current).add(profile));
                                                            if (
                                                                result.imported > 0 ||
                                                                (result.siteStorage?.imported ?? 0) > 0
                                                            )
                                                                dismissBrowserImportOffer();
                                                            toast.success({ message: resultMessage(result) });
                                                        } else if (result.ok)
                                                            toast.warning({ message: resultMessage(result) });
                                                        else toast.error({ message: resultMessage(result) });
                                                    })
                                                    .catch(() =>
                                                        toast.error({ message: 'Couldn’t import browser data' })
                                                    )
                                                    .finally(() => setPending(null));
                                            }}
                                        >
                                            {done ? 'Imported' : 'Import'}
                                        </Button>
                                    </div>
                                </SettingsLayout.Row>
                            );
                        })}
                    </SettingsLayout.Card>
                )}
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});
