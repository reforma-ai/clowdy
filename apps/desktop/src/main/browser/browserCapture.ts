import path from 'node:path';
import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { app, BaseWindow, ipcMain, WebContentsView } from 'electron';

import type { DesktopCapturerSource, IpcMainEvent } from 'electron';

export interface CaptureChoice {
    source: DesktopCapturerSource;
    shareAudio: boolean;
}

const pickerPage =
    () => `<!doctype html><html lang="${getLocale()}"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>
*{box-sizing:border-box}body{margin:0;padding:20px;font:13px system-ui;background:Canvas;color:CanvasText}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 16px;overflow-wrap:anywhere}.sources{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;max-height:52vh;overflow:auto}button{color:inherit;font:inherit;cursor:pointer}.source{background:transparent;border:1px solid color-mix(in srgb,CanvasText 24%,transparent);border-radius:8px;padding:5px;text-align:left;min-width:0}.source:focus-visible,.source:hover{outline:2px solid Highlight}.source img{width:100%;aspect-ratio:16/10;object-fit:contain;background:color-mix(in srgb,CanvasText 8%,Canvas);border-radius:4px}.source span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:5px 3px}.footer{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:16px}.footer button{padding:6px 14px}label[hidden]{display:none}
</style></head><body><h1>${escapeHtml(m.main_choose_what_to_share())}</h1><p id="origin"></p><div class="sources" role="group" aria-label="${escapeHtml(m.main_screens_and_windows())}"></div><p id="empty" hidden>${escapeHtml(m.main_no_screens_or_windows_found())}</p><div class="footer"><label hidden><input type="checkbox"> ${escapeHtml(m.main_share_system_audio_from_all_apps())}</label><button type="button" id="cancel">${escapeHtml(m.main_cancel())}</button></div></body></html>`;

/** The picker gets only source names and thumbnails; the requesting page cannot access its IPC. */
export function pickDisplaySource(
    parent: BaseWindow,
    origin: string,
    sources: readonly DesktopCapturerSource[],
    allowAudio: boolean,
    signal?: AbortSignal
): Promise<CaptureChoice | null> {
    if (parent.isDestroyed() || signal?.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
        const window = new BaseWindow({
            parent,
            modal: true,
            width: 700,
            height: 520,
            minWidth: 360,
            minHeight: 300,
            show: false,
            title: m.main_share_screen(),
        });
        const view = new WebContentsView({
            webPreferences: {
                preload: path.join(app.getAppPath(), 'dist/preload/browserCapture.cjs'),
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
            },
        });
        window.contentView.addChildView(view);
        const resize = () => {
            const [width, height] = window.getContentSize();
            view.setBounds({ x: 0, y: 0, width, height });
        };
        resize();
        window.on('resize', resize);
        let settled = false;
        const finish = (choice: CaptureChoice | null) => {
            if (settled) return;
            settled = true;
            ipcMain.removeListener('browser-capture-choice', onChoice);
            signal?.removeEventListener('abort', onAbort);
            if (!window.isDestroyed()) window.close();
            if (!view.webContents.isDestroyed()) view.webContents.close();
            resolve(choice);
        };
        const onChoice = (event: IpcMainEvent, id: unknown, shareAudio: unknown) => {
            if (event.sender !== view.webContents || event.senderFrame !== event.sender.mainFrame) return;
            if (id === null) {
                finish(null);
                return;
            }
            const source = typeof id === 'string' ? sources.find(item => item.id === id) : undefined;
            if (source) finish({ source, shareAudio: allowAudio && shareAudio === true });
        };
        const onAbort = () => finish(null);
        signal?.addEventListener('abort', onAbort, { once: true });
        ipcMain.on('browser-capture-choice', onChoice);
        if (signal?.aborted) {
            finish(null);
            return;
        }
        window.once('closed', () => finish(null));
        view.webContents.once('render-process-gone', () => finish(null));
        view.webContents.once('did-fail-load', () => finish(null));
        view.webContents.once('did-finish-load', () => {
            if (settled || window.isDestroyed()) return;
            view.webContents.send('browser-capture-sources', {
                origin,
                allowAudio,
                sources: sources.map(source => ({
                    id: source.id,
                    name: source.name,
                    thumbnail: source.thumbnail.toDataURL(),
                })),
            });
            window.show();
        });
        void view.webContents
            .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pickerPage())}`)
            .catch(() => finish(null));
    });
}

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}
