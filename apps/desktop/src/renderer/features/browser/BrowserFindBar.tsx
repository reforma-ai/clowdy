import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronUp, Close } from '@clowdy/icons/14';
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';

import styles from './BrowserFindBar.module.css';

import type { BrowserFindState } from '../../../shared/browser';

interface BrowserFindBarProps {
    find: BrowserFindState;
    /** Searches the page. `findNext` goes on with the same text to its next (or, with `forward` false, previous) match; a new text starts over. */
    onFind: (text: string, options: { forward: boolean; findNext: boolean }) => void;
    onClose: () => void;
}

/** `No matches` when the page has none, otherwise `2 of 14`. Nothing while there is no text. */
function matchLabel(text: string, { ordinal, matches }: BrowserFindState): string | null {
    if (text === '') return null;
    if (matches === 0) return m.common_no_matches();

    return m.desktop_connections__v0_of_v1({ v0: ordinal, v1: matches });
}

/**
 * The search of the selected page, in a bar under the toolbar. Chromium does the searching and highlights the matches on the page; the bar is its field, its count
 * and its steps. Enter goes to the next match, Shift+Enter to the previous, Escape closes the bar and clears the page. It is the bar of one tab: the panel
 * gives each tab its own (`key`), so another tab starts from its own text.
 */
export function BrowserFindBar({ find, onFind, onClose }: BrowserFindBarProps) {
    const field = useRef<HTMLInputElement>(null);
    const [text, setText] = useState(find.text);

    // The bar was asked for again (the menu, Cmd/Ctrl+F over the page): the field takes the focus and its text is selected, to be typed over.
    useLayoutEffect(() => {
        field.current?.focus();
        field.current?.select();
    }, [find.request]);

    const step = (forward: boolean) => {
        if (text !== '') onFind(text, { forward, findNext: true });
    };

    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
        } else if (event.key === 'Enter') {
            event.preventDefault();
            step(!event.shiftKey);
        }
    };

    const label = matchLabel(text, find);

    return (
        <div className={styles.bar} role="search" aria-label={m.desktop_settings_copy_find_in_page()}>
            <Input
                className={styles.field}
                variant="transparent"
                type="text"
                size="sm"
                aria-label={m.desktop_settings_copy_find_in_page()}
                placeholder={m.desktop_settings_copy_find_in_page()}
                value={text}
                inputRef={field}
                onChange={(value: string) => {
                    setText(value);
                    onFind(value, { forward: true, findNext: false });
                }}
                onKeyDown={onKeyDown}
            />
            <div className={styles.trail}>
                <Text variant="xs" color="secondary" className={styles.count} aria-live="polite">
                    {label}
                </Text>
                <Button
                    variant="filling"
                    size="xs"
                    iconOnly
                    aria-label={m.desktop_settings_copy_previous_match()}
                    tooltip={m.desktop_settings_copy_previous_match()}
                    tooltipPlacement="bottom"
                    preventFocusOnPress
                    onPress={() => step(false)}
                >
                    <ChevronUp />
                </Button>
                <Button
                    variant="filling"
                    size="xs"
                    iconOnly
                    aria-label={m.desktop_settings_copy_next_match()}
                    tooltip={m.desktop_settings_copy_next_match()}
                    tooltipPlacement="bottom"
                    preventFocusOnPress
                    onPress={() => step(true)}
                >
                    <ChevronDown />
                </Button>
                <Button
                    variant="filling"
                    size="xs"
                    iconOnly
                    aria-label={m.desktop_settings_copy_close_find()}
                    tooltip={m.common_close()}
                    tooltipPlacement="bottom"
                    preventFocusOnPress
                    onPress={onClose}
                >
                    <Close />
                </Button>
            </div>
        </div>
    );
}
