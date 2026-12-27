import { autocompleteActiveOption, autocompleteOptionKey } from '@clowdy/components/Autocomplete';
import { Input, type InputProps } from '@clowdy/components/Input';
import { ListBox, ListBoxItem } from '@clowdy/components/List';
import * as m from '@clowdy/i18n/messages';
import { Globe } from '@clowdy/icons/14';
import { useState } from 'react';
import { Autocomplete } from 'react-aria-components';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { whyNotOpenRemoteServer } from '../servers/serverActions';
import { BrowserFavicon } from './BrowserFavicon';
import { type ServerTarget, useBrowserServers } from './BrowserServers';
import styles from './BrowserTab.module.css';
import { type RecentPage, recentPageUrl } from './browserHistory';
import { SiteIcon } from './SiteIcon';

import type { ReactNode } from 'react';

type AddressProps = Omit<
    Extract<InputProps, { type: 'text' | 'email' | 'password' | 'search' | 'tel' | 'url' }>,
    'type' | 'onSubmit'
> & {
    value: string;
    onChange: (value: string) => void;
    onSubmit: (value: string) => void;
    recent: readonly RecentPage[];
    target?: ServerTarget | false;
    addressPreview?: ReactNode;
};

export function BrowserAddress({ target, onChange, ...props }: AddressProps) {
    const transport = useOptionalPlaceTransport();
    const [suggest, setSuggest] = useState(false);
    const view = {
        ...props,
        query: suggest && !props.isDisabled ? props.value.trim() : '',
        onChange: (value: string) => {
            setSuggest(true);
            onChange(value);
        },
        dismiss: () => setSuggest(false),
    };

    return transport && target !== false ? (
        <AddressWithShortcuts {...view} target={target} />
    ) : (
        <AddressField {...view} shortcuts={[]} />
    );
}

type AddressView = Omit<AddressProps, 'target'> & { query: string; dismiss: () => void };

function AddressWithShortcuts({ target, ...props }: AddressView & { target?: ServerTarget }) {
    const { servers, actions } = useBrowserServers(target, !!props.query);
    const shortcuts: RecentPage[] = [];
    for (const { server, canOpen } of servers?.rows ?? []) {
        if (!canOpen || !server.url) continue;
        const refusal = target ? whyNotOpenRemoteServer(server, 'device') : actions.whyNotOpen(server);
        const url = recentPageUrl(server.url);
        if (!refusal && url) shortcuts.push({ url: url.href, title: server.name });
    }

    return <AddressField {...props} shortcuts={shortcuts} useSiteIcons={!target} />;
}

function AddressField({
    query,
    dismiss,
    recent,
    addressPreview,
    shortcuts,
    useSiteIcons,
    value,
    onChange,
    onBlur,
    onSubmit,
    ...props
}: AddressView & { shortcuts: readonly RecentPage[]; useSiteIcons?: boolean }) {
    const matching = new Map<string, RecentPage>();
    if (query) {
        const words = query.toLowerCase().split(/\s+/);
        for (const page of [...shortcuts, ...recent]) {
            if (matching.has(page.url)) continue;
            const text = `${page.title} ${page.url}`.toLowerCase();
            if (!words.every(word => text.includes(word))) continue;
            matching.set(page.url, page);
            if (matching.size === 6) break;
        }
    }

    const submit = (address: string) => {
        dismiss();
        onSubmit(address);
    };

    return (
        <div
            onKeyDownCapture={event => {
                if (!(event.target instanceof HTMLInputElement) || event.nativeEvent.isComposing) return;
                if (event.key === 'Escape' && matching.size > 0) {
                    event.preventDefault();
                    event.stopPropagation();
                    dismiss();
                } else if (event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    const key = autocompleteOptionKey(autocompleteActiveOption(event.target));
                    const address = key == null ? value : (matching.get(String(key))?.url ?? value);
                    requestAnimationFrame(() => submit(address));
                }
            }}
        >
            <Autocomplete inputValue={value} onInputChange={onChange} disableAutoFocusFirst>
                <div className={styles.addressField}>
                    <Input
                        {...props}
                        type="text"
                        onBlur={event => {
                            // React Aria moves virtual focus to a suggestion while the input keeps real focus.
                            if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) return;
                            dismiss();
                            onBlur?.(event);
                        }}
                    />
                    {addressPreview}
                </div>
                {matching.size > 0 && (
                    <div className={styles.addressSuggestions}>
                        <ListBox
                            items={matching.values()}
                            aria-label={m.desktop_connections_address_suggestions()}
                            onAction={key => submit(String(key))}
                        >
                            {page => {
                                const favicon = page.favicon ?? recent.find(visit => visit.url === page.url)?.favicon;
                                const fallback = <Globe aria-hidden="true" />;
                                const icon = favicon ? (
                                    <BrowserFavicon src={favicon} />
                                ) : useSiteIcons ? (
                                    <SiteIcon url={page.url} fallback={fallback} />
                                ) : (
                                    fallback
                                );
                                return (
                                    <ListBoxItem
                                        id={page.url}
                                        textValue={page.title}
                                        icon={icon}
                                        description={page.url.replace(/^https?:\/\//, '').replace(/\/$/, '')}
                                    >
                                        {page.title}
                                    </ListBoxItem>
                                );
                            }}
                        </ListBox>
                    </div>
                )}
            </Autocomplete>
        </div>
    );
}
