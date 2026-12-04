import { ipcRenderer } from 'electron';

window.addEventListener('DOMContentLoaded', () => {
    const input = document.querySelector<HTMLInputElement>('input');
    const form = document.querySelector<HTMLFormElement>('form');
    if (!input || !form) return;
    input.addEventListener('input', () => input.setCustomValidity(''));
    ipcRenderer.on('browser-popup-invalid', () => {
        input.setCustomValidity('Enter a valid address');
        input.reportValidity();
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        ipcRenderer.send('browser-popup-action', 'navigate', input.value);
        input.blur();
    });
    for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-action]')) {
        button.addEventListener('click', () => ipcRenderer.send('browser-popup-action', button.dataset.action));
    }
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
