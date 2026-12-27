import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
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
import { useEffect, useState } from 'react';

import { useRootStore } from '../../stores';
import { SystemAccessRow } from '../settings';
import diaIcon from './assets/dia.png';
import { BrowserDataSettings } from './BrowserDataSettings';
import { BrowserDownloadsSettings } from './BrowserDownloadsSettings';
import { BrowserEnabledCard } from './BrowserEnabledCard';
import { BrowserLinksSettings } from './BrowserLinksSettings';
import styles from './BrowserSettings.module.css';
import { BrowserSiteAccess } from './BrowserSiteAccess';
import { dismissBrowserImportOffer } from './browserImportOffer';

import type { BrowserImportProfile, BrowserImportResult } from '../../bridge/browser';

function resultMessage(result: BrowserImportResult): string {
    if (result.ok) {
        const imported = m.desktop_connections_import_cookies({ count: result.imported });
        const cookies = result.skipped
            ? m.desktop_connections_import_skipped({ summary: imported, count: result.skipped })
            : imported;
        const storage = result.siteStorage;
        if (!storage) return cookies;
        if (storage.status === 'closeTabs') return m.desktop_connections_import_close_tabs({ summary: cookies });
        if (storage.status === 'failed') return m.desktop_connections_import_storage_failed({ summary: cookies });
        if (!storage.skipped && !storage.skippedOrigins)
            return m.desktop_connections_import_storage_plain({ summary: cookies, count: storage.imported });
        return m.desktop_connections_import_storage({
            summary: cookies,
            count: storage.imported,
            skipped: storage.skipped,
            sites: storage.skippedOrigins,
        });
    }
    switch (result.reason) {
        case 'needsFullDiskAccess':
            return m.desktop_connections_allow_clowdy_full_disk_access_in_macos_settings_then_try_again();
        case 'needsKeychainApproval':
            return m.desktop_connections_allow_access_to_the_browser_s_keychain_when_prompted_then_try_again();
        case 'unsupportedPlatform':
            return m.desktop_connections_this_browser_cannot_be_imported_on_this_system();
        case 'unavailable':
            return m.desktop_connections_the_selected_browser_profile_is_no_longer_available();
        case 'saveFailed':
            return m.desktop_connections_import_save_failed({ count: result.imported });
        case 'busy':
            return m.desktop_connections_browser_is_busy_try_again();
        default:
            return m.desktop_connections_couldn_t_read_browser_data_make_sure_the_profile_is_available_then_try_again();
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

/** What Settings > Browser shows while the built-in browser is on, under its switch. */
const BrowserOptions = observer(function BrowserOptions() {
    const bridge = window.desktop?.browser;
    const [profiles, setProfiles] = useState<BrowserImportProfile[] | null>(null);
    const [selected, setSelected] = useState<Record<string, string>>({});
    const [pending, setPending] = useState<string | null>(null);
    const [imported, setImported] = useState<Set<string>>(() => new Set());
    const [loadFailed, setLoadFailed] = useState(false);
    const [needsFullDiskAccess, setNeedsFullDiskAccess] = useState(false);
    const importError = !bridge
        ? m.desktop_connections_browser_import_is_available_in_the_desktop_app()
        : loadFailed
          ? m.desktop_connections_couldn_t_find_browser_profiles()
          : undefined;

    useEffect(() => {
        if (!bridge) return;
        let active = true;
        void bridge.importSources().then(
            found => {
                if (!active) return;
                setProfiles(found);
                setLoadFailed(false);
            },
            () => {
                if (active) setLoadFailed(true);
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
        <SettingsLayout.Page
            description={m.desktop_connections_choose_where_links_and_downloads_go_and_manage_browser_data()}
        >
            <BrowserEnabledCard />
            <BrowserSiteAccess />
            <BrowserLinksSettings />
            <BrowserDownloadsSettings />
            <BrowserDataSettings />
            <SettingsLayout.Section
                searchId="browser.import-data"
                title={m.desktop_connections_import_browser_data()}
                description={m.desktop_connections_browser_import_notice()}
            >
                {importError ? (
                    <p role="status">{importError}</p>
                ) : profiles === null ? (
                    <div className={styles.loading} role="status">
                        <Spinner size="sm" />
                        {m.desktop_connections_finding_browsers()}
                    </div>
                ) : profiles.length === 0 ? (
                    <SettingsLayout.EmptyCard label={m.desktop_connections_no_supported_browsers_found()} />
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
                                                aria-label={m.desktop_settings_browser_profile({ browser })}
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
                                            aria-label={
                                                done
                                                    ? m.desktop_settings_browser_imported({ browser })
                                                    : m.desktop_settings_browser_import({ browser })
                                            }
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
                                                            setNeedsFullDiskAccess(false);
                                                            setImported(current => new Set(current).add(profile));
                                                            if (
                                                                result.imported > 0 ||
                                                                (result.siteStorage?.imported ?? 0) > 0
                                                            )
                                                                dismissBrowserImportOffer();
                                                            toast.success({ message: resultMessage(result) });
                                                        } else if (result.ok) {
                                                            setNeedsFullDiskAccess(false);
                                                            toast.warning({ message: resultMessage(result) });
                                                        } else {
                                                            if (result.reason === 'needsFullDiskAccess')
                                                                setNeedsFullDiskAccess(true);
                                                            toast.error({ message: resultMessage(result) });
                                                        }
                                                    })
                                                    .catch(() =>
                                                        toast.error({
                                                            message:
                                                                m.desktop_connections_couldn_t_import_browser_data(),
                                                        })
                                                    )
                                                    .finally(() => setPending(null));
                                            }}
                                        >
                                            {done ? m.desktop_connections_imported() : m.desktop_connections_import()}
                                        </Button>
                                    </div>
                                </SettingsLayout.Row>
                            );
                        })}
                    </SettingsLayout.Card>
                )}
                {window.desktop?.platform === 'darwin' && (
                    <SettingsLayout.Card>
                        <SystemAccessRow kind="disk" statusOverride={needsFullDiskAccess ? 'denied' : undefined} />
                    </SettingsLayout.Card>
                )}
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});

/** Settings > Browser. The switch is its first card; with the built-in browser off it is all there is, because none of the other settings has anything to act on. */
export const BrowserSettings = observer(function BrowserSettings() {
    const { browserSettings } = useRootStore();

    if (browserSettings.enabled) return <BrowserOptions />;

    return (
        <SettingsLayout.Page
            description={m.desktop_connections_the_built_in_browser_is_off_so_links_open_in_your_system_browser()}
        >
            <BrowserEnabledCard />
        </SettingsLayout.Page>
    );
});
