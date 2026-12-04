import { ipcRenderer } from 'electron';

type Source = { id: string; name: string; thumbnail: string };

window.addEventListener('DOMContentLoaded', () => {
    const list = document.querySelector<HTMLDivElement>('.sources');
    const label = document.querySelector<HTMLLabelElement>('.footer label');
    const checkbox = label?.querySelector<HTMLInputElement>('input');
    const origin = document.querySelector<HTMLParagraphElement>('#origin');
    const empty = document.querySelector<HTMLParagraphElement>('#empty');
    const cancel = () => ipcRenderer.send('browser-capture-choice', null);
    document.querySelector('#cancel')?.addEventListener('click', cancel);
    window.addEventListener('keydown', event => {
        if (event.key === 'Escape') cancel();
    });
    ipcRenderer.on(
        'browser-capture-sources',
        (_event, data: { origin: string; allowAudio: boolean; sources: Source[] }) => {
            if (!list || !origin) return;
            origin.textContent = `Share with ${data.origin}`;
            if (label) label.hidden = !data.allowAudio;
            if (empty) empty.hidden = data.sources.length > 0;
            for (const source of data.sources) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'source';
                const image = document.createElement('img');
                image.alt = '';
                image.src = source.thumbnail;
                const text = document.createElement('span');
                text.textContent = source.name;
                button.append(image, text);
                button.addEventListener('click', () =>
                    ipcRenderer.send('browser-capture-choice', source.id, checkbox?.checked === true)
                );
                list.append(button);
            }
        }
    );
});
