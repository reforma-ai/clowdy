import { Button } from '@clowdy/components/Button';
import { Hotkey } from '@clowdy/components/Hotkey';
import { Menu, MenuItem, MenuSeparator, MenuTrigger, RowActionButton, RowControls } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { More, Undo } from '@clowdy/icons/14';
import { useState } from 'react';

import styles from './BrowserMenu.module.css';

import type { KeyboardEvent } from 'react';
import type { BrowserCommand } from '../../../shared/browser';

interface PageMenuProps {
    /** Whether a page is on show. The page's own items wait for one, as the toolbar's reload does. */
    hasPage: boolean;
    /** The page's zoom in percent. */
    zoom: number;
    send: (command: BrowserCommand) => void;
    /** Opens Settings → Browser. */
    onOpenSettings: () => void;
    /** Opens the dialog that clears the browser's data. Nothing until the dialog is wired. */
    onClearData?: () => void;
    close: () => void;
}

/** The zoom row's controls: out, the percent, in, and back to 100%. They are the row's own, so a press on one does not choose the row or close the menu. */
function ZoomControls({ hasPage, zoom, send }: Pick<PageMenuProps, 'hasPage' | 'zoom' | 'send'>) {
    return (
        <RowControls className={styles.zoom}>
            <span className={styles.stepper}>
                <Button
                    variant="transparent"
                    size="xs"
                    iconOnly
                    preventFocusOnPress
                    aria-label={m.desktop_connections_zoom_out()}
                    isDisabled={!hasPage}
                    onPress={() => send({ type: 'zoom', step: 'out' })}
                >
                    −
                </Button>
                <Text variant="sm" className={styles.percent} aria-live="polite">
                    {`${zoom}%`}
                </Text>
                <Button
                    variant="transparent"
                    size="xs"
                    iconOnly
                    preventFocusOnPress
                    aria-label={m.desktop_connections_zoom_in()}
                    isDisabled={!hasPage}
                    onPress={() => send({ type: 'zoom', step: 'in' })}
                >
                    +
                </Button>
            </span>
            <RowActionButton
                icon={<Undo />}
                label={m.desktop_connections_reset_zoom()}
                isDisabled={!hasPage || zoom === 100}
                onPress={() => send({ type: 'zoom', step: 'reset' })}
            />
        </RowControls>
    );
}

/** The content of the page menu. Mounted only while the popover is open. */
export function PageMenuContent({ hasPage, zoom, send, onOpenSettings, onClearData, close }: PageMenuProps) {
    // The arrows on the zoom row are its keyboard, as the buttons at its end are the pointer's: left zooms out, right zooms in. The keys are on the row, which is where a menu has them.
    const zoomKeys = (event: KeyboardEvent) => {
        if (!hasPage || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
        if (!(event.target instanceof Element) || event.target.getAttribute('data-key') !== 'zoom') return;
        event.preventDefault();
        send({ type: 'zoom', step: event.key === 'ArrowLeft' ? 'out' : 'in' });
    };

    return (
        // The wrapper only listens: a menu has no key handler of its own, and the zoom row's arrows bubble up to here.
        <div onKeyDown={zoomKeys}>
            <Menu aria-label={m.desktop_connections_page()} size="sm">
                <MenuItem
                    id="zoom"
                    textValue={m.desktop_connections_zoom()}
                    isDisabled={!hasPage}
                    shouldCloseOnSelect={false}
                    endAffix={<ZoomControls hasPage={hasPage} zoom={zoom} send={send} />}
                >
                    {m.desktop_connections_zoom()}
                </MenuItem>
                <MenuItem
                    id="find"
                    isDisabled={!hasPage}
                    endAffix={<Hotkey hotkey="mod+f" />}
                    onAction={() => {
                        close();
                        send({ type: 'openFind' });
                    }}
                >
                    {m.desktop_settings_copy_find_in_page()}
                </MenuItem>
                <MenuItem
                    id="print"
                    isDisabled={!hasPage}
                    endAffix={<Hotkey hotkey="mod+p" />}
                    onAction={() => {
                        close();
                        send({ type: 'print' });
                    }}
                >
                    {m.desktop_connections_print()}
                </MenuItem>
                <MenuSeparator />
                {onClearData && (
                    <MenuItem id="clear" onAction={onClearData}>
                        {m.desktop_connections_open_clear_data_dialog()}
                    </MenuItem>
                )}
                <MenuItem id="settings" onAction={onOpenSettings}>
                    {m.desktop_connections_browser_settings()}
                </MenuItem>
            </Menu>
        </div>
    );
}

/** The `…` button at the end of the toolbar: the menu of the page that is on show, with zoom, find and print, and the way to the browser's own settings. */
export function PageMenuButton({ onOpenSettings, onClearData, ...page }: Omit<PageMenuProps, 'close'>) {
    const [isOpen, setIsOpen] = useState(false);

    return (
        <MenuTrigger isOpen={isOpen} onOpenChange={setIsOpen}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                aria-label={m.desktop_conversation_more()}
                tooltip={m.desktop_conversation_more()}
                tooltipDisabled={isOpen}
            >
                <More />
            </Button>
            <Popover placement="bottom end" spacing="xs" width={300}>
                <PageMenuContent
                    {...page}
                    onOpenSettings={onOpenSettings}
                    onClearData={onClearData}
                    close={() => setIsOpen(false)}
                />
            </Popover>
        </MenuTrigger>
    );
}
