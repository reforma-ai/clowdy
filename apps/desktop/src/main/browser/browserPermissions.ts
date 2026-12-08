import { desktopCapturer, dialog, webContents } from 'electron';

import { pickDisplaySource } from './browserCapture';
import { controlledPages } from './browserControlledPages';
import { installBrowserDevices } from './browserDevices';

import type { BaseWindow, Session } from 'electron';
import type { BrowserDownloads } from './browserDownloads';

/** Ask before exposing capabilities to a site. Grants stay scoped to what the user allowed. */
export function installBrowserPermissions(
    session: Session,
    windowFor: (contentsId: number) => BaseWindow | undefined,
    downloads?: BrowserDownloads
): void {
    const granted = new Set<string>();
    const originOf = (url: string | undefined) => {
        const parsed = url && URL.parse(url);
        return parsed && (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.origin : undefined;
    };
    const key = (origin: string, permission: string, scope = '') => `${origin}\0${permission}\0${scope}`;
    session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
        if (permission === 'clipboard-sanitized-write') return true;
        if (permission === 'openExternal' || permission === 'display-capture' || permission === 'unknown') return false;
        const origin = originOf(details.securityOrigin ?? details.requestingUrl ?? requestingOrigin);
        if (!origin) return false;
        if (permission === 'hid' || permission === 'serial' || permission === 'usb') {
            const window = contents && windowFor(contents.id);
            return !!window && !window.isDestroyed();
        }
        if (permission === 'media') {
            const type = details.mediaType;
            return (type === 'audio' || type === 'video') && granted.has(key(origin, permission, type));
        }
        if (permission === 'fileSystem') {
            if (!details.filePath || !details.fileAccessType) return false;
            return granted.has(key(origin, permission, `${details.fileAccessType}\0${details.filePath}`));
        }
        return granted.has(key(origin, permission));
    });
    session.setPermissionRequestHandler((contents, permission, callback, details) => {
        if (permission === 'clipboard-sanitized-write') {
            callback(true);
            return;
        }
        const window = windowFor(contents.id);
        const origin = originOf(
            'securityOrigin' in details ? (details.securityOrigin ?? details.requestingUrl) : details.requestingUrl
        );
        if (!window || window.isDestroyed() || !origin || permission === 'unknown') {
            callback(false);
            return;
        }
        let message = `Allow ${permission}?`;
        let detail = origin;
        let keys = [key(origin, permission)];
        if (permission === 'media') {
            const types =
                'mediaTypes' in details
                    ? (details.mediaTypes?.filter(type => type === 'audio' || type === 'video') ?? [])
                    : [];
            keys = types.map(type => key(origin, permission, type));
            const labels = types.map(type => (type === 'audio' ? 'microphone' : 'camera'));
            message = `Allow access to ${labels.length ? labels.join(' and ') : 'camera or microphone'}?`;
        } else if (permission === 'fileSystem') {
            const path = 'filePath' in details ? details.filePath : undefined;
            const access = 'fileAccessType' in details ? details.fileAccessType : undefined;
            if (!path || (access !== 'readable' && access !== 'writable')) {
                callback(false);
                return;
            }
            keys = [key(origin, permission, `${access}\0${path}`)];
            message =
                access === 'writable'
                    ? 'Allow this site to change a file or folder?'
                    : 'Allow this site to read a file or folder?';
            detail = `${origin}\n${path}`;
        } else if (permission === 'openExternal') {
            const target = 'externalURL' in details ? details.externalURL : undefined;
            const parsed = target && target.length <= 8192 ? URL.parse(target) : undefined;
            if (!parsed || ['app:', 'file:', 'javascript:', 'data:'].includes(parsed.protocol)) {
                callback(false);
                return;
            }
            keys = [];
            message = 'Allow this site to open another app?';
            detail = `${origin}\n${target}`;
        } else if (permission === 'display-capture') {
            keys = [];
            message = 'Allow this site to capture your screen?';
        }
        if (keys.length > 0 && keys.every(value => granted.has(value))) {
            callback(true);
            return;
        }
        void dialog
            .showMessageBox(window, {
                type: 'question',
                buttons: ['Deny', 'Allow'],
                defaultId: 0,
                cancelId: 0,
                message,
                detail,
            })
            .then(
                result => {
                    if (result.response === 1) for (const value of keys) granted.add(value);
                    callback(result.response === 1);
                },
                () => callback(false)
            );
    });
    session.setDisplayMediaRequestHandler((request, callback) => {
        const frame = request.frame;
        const origin = originOf(request.securityOrigin);
        const contents = frame && webContents.fromFrame(frame);
        const window = contents && windowFor(contents.id);
        if (
            !frame ||
            frame.isDestroyed() ||
            !contents ||
            !window ||
            window.isDestroyed() ||
            !request.userGesture ||
            !request.videoRequested ||
            !origin ||
            originOf(frame.url) !== origin
        ) {
            callback(null);
            return;
        }
        const abort = new AbortController();
        const onNavigation = (event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
            if (event.frame === frame && !event.isSameDocument) abort.abort();
        };
        const onDestroyed = () => abort.abort();
        contents.on('did-start-navigation', onNavigation);
        contents.once('destroyed', onDestroyed);
        void desktopCapturer
            .getSources({ types: ['screen', 'window'], thumbnailSize: { width: 240, height: 150 } })
            .then(sources =>
                pickDisplaySource(
                    window,
                    origin,
                    sources,
                    process.platform === 'win32' && request.audioRequested,
                    abort.signal
                )
            )
            .then(
                choice => {
                    if (
                        !choice ||
                        frame.isDestroyed() ||
                        contents.isDestroyed() ||
                        window.isDestroyed() ||
                        originOf(frame.url) !== origin
                    ) {
                        callback(null);
                        return;
                    }
                    callback({ video: choice.source, ...(choice.shareAudio ? { audio: 'loopback' as const } : {}) });
                },
                () => callback(null)
            )
            .finally(() => {
                contents.off('did-start-navigation', onNavigation);
                contents.off('destroyed', onDestroyed);
            });
    });
    installBrowserDevices(session, windowFor);
    session.on('will-download', (event, item, contents) => {
        const controlled = controlledPages.get(contents);
        if (controlled) {
            event.preventDefault();
            try {
                controlled.download(item.getFilename());
            } catch {
                // The download remains cancelled if its notification fails.
            }
            return;
        }
        const window = windowFor(contents.id);
        if (!window || window.isDestroyed()) {
            event.preventDefault();
            return;
        }
        if (downloads?.save(item, window)) return;
        const path = dialog.showSaveDialogSync(window, { defaultPath: item.getFilename() });
        if (path) item.setSavePath(path);
        else event.preventDefault();
    });
}
