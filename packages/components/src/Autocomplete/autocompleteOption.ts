import type { Key } from 'react-aria-components';

/**
 * RAC {@link ListBoxItem} `id` is mirrored as `data-key` on the option node.
 * Prefer this over scraping visible labels.
 */
export function autocompleteOptionKey(option: HTMLElement | null): Key | null {
    if (!option) {
        return null;
    }

    return option.dataset.key ?? option.getAttribute('data-key');
}

/** First `[role="option"]` in the listbox controlled by `input`. */
export function autocompleteFirstOption(input: HTMLInputElement): HTMLElement | null {
    const listboxId = input.getAttribute('aria-controls');

    if (!listboxId) {
        return null;
    }

    return document.getElementById(listboxId)?.querySelector<HTMLElement>('[role="option"]') ?? null;
}

/** Option currently pointed at by `aria-activedescendant`, if any. */
export function autocompleteActiveOption(input: HTMLInputElement): HTMLElement | null {
    const activeId = input.getAttribute('aria-activedescendant');

    return activeId ? document.getElementById(activeId) : null;
}
