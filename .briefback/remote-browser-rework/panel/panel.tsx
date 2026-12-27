/** The real hosted panel over a real relay, mounted over the fixture app. See README.md. */
import { createRoot } from 'react-dom/client';

import { HttpTransport } from '../../../packages/app/src/daemon/httpTransport';
import HostedBrowserPage from '../../../packages/app/src/features/browser/HostedBrowserPage';
import { RootStoreProvider } from '../../../packages/app/src/stores/hooks';

const info = await (await fetch(new URL('./connection.json', import.meta.url))).json();
const transport = new HttpTransport({
    url: `${location.origin}/v1/machines/${info.machineId}/daemon`,
    token: info.token,
    backendTunnel: true,
    isLocal: false,
    workspaceOperations: ['hosted-browser-stream'],
});
const element = document.createElement('div');
element.style.cssText =
    'position:fixed;inset:0;display:flex;flex-direction:column;z-index:99999;background:var(--color-surface)';
document.body.append(element);
const { root } = (window as unknown as { __clowdy: { root: never } }).__clowdy;
createRoot(element).render(
    <RootStoreProvider value={root}>
        <HostedBrowserPage transport={transport} projectId={info.projectId} />
    </RootStoreProvider>
);

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const image = () => element.querySelector<HTMLImageElement>('img[src^="blob:"]');
async function until(what: string, ready: () => unknown) {
    for (const end = performance.now() + 15_000; !ready(); await wait(50))
        if (performance.now() > end) throw new Error(`No ${what}`);
}
Object.assign(window, {
    __panel: {
        async open(path = '') {
            const address = element.querySelector('input')!;
            address.focus();
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(address, info.page + path);
            address.dispatchEvent(new Event('input', { bubbles: true }));
            await wait(50);
            address.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            await until('picture', () => image()?.naturalWidth);
            await wait(1500);
        },
        async click(x: number, y: number) {
            const target = image()!;
            const box = target.getBoundingClientRect();
            const at = { clientX: box.x + box.width * x, clientY: box.y + box.height * y, button: 0, pointerId: 1 };
            for (const type of ['pointerdown', 'pointerup'])
                target.dispatchEvent(
                    new PointerEvent(type, { ...at, bubbles: true, cancelable: true, isPrimary: true, detail: 1 })
                );
            await wait(1000);
        },
    },
});
