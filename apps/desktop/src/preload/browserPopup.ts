import { ipcRenderer } from 'electron';

import type { BrowserPopupLocale } from '../shared/browser';

window.addEventListener('DOMContentLoaded', () => {
    const input = document.querySelector<HTMLInputElement>('input');
    const form = document.querySelector<HTMLFormElement>('form');
    if (!input || !form) return;
    input.addEventListener('input', () => input.setCustomValidity(''));
    ipcRenderer.on('browser-popup-invalid', (_event, message: string) => {
        input.setCustomValidity(message);
        input.reportValidity();
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        ipcRenderer.send('browser-popup-action', 'navigate', input.value);
        input.blur();
    });
    const buttons = document.querySelectorAll<HTMLButtonElement>('button[data-action]');
    for (const button of buttons) {
        button.addEventListener('click', () => ipcRenderer.send('browser-popup-action', button.dataset.action));
    }
    ipcRenderer.on('browser-popup-locale', (_event, locale: BrowserPopupLocale) => {
        document.documentElement.lang = locale.language;
        input.setAttribute('aria-label', locale.address);
        input.placeholder = locale.placeholder;
        if (input.validity.customError) input.setCustomValidity(locale.invalidAddress);
        for (const button of buttons) {
            const action = button.dataset.action;
            if (action === 'back' || action === 'forward' || action === 'reload') {
                button.setAttribute('aria-label', locale[action]);
            }
        }
    });
    ipcRenderer.on('browser-popup-focus', () => {
        input.focus();
        input.select();
    });
    ipcRenderer.on('browser-popup-state', (_event, state: { url: string; back: boolean; forward: boolean }) => {
        if (document.activeElement !== input) input.value = state.url === 'about:blank' ? '' : state.url;
        const back = document.querySelector<HTMLButtonElement>('[data-action="back"]');
        const forward = document.querySelector<HTMLButtonElement>('[data-action="forward"]');
        if (back) back.disabled = !state.back;
        if (forward) forward.disabled = !state.forward;
    });
});
