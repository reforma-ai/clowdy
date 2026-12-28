import path from 'node:path';
import * as m from '@clowdy/i18n/messages';
import {
    app,
    BrowserWindow,
    dialog,
    type IpcMain,
    type IpcMainInvokeEvent,
    Notification,
    systemPreferences,
} from 'electron';
import { z } from 'zod';

import { SSH_KEYS_CHANNELS } from '../../shared/sshKeys';
import { SshKeySources } from './keySources';
import { knownServerName } from './knownServers';
import { SshKeySharing } from './sharing';
import { SshSharingStore } from './store';

import type { SshApprovalRequest, SshSharingUpdate } from '../../shared/sshKeys';
import type { BackendService } from '../backends/service';

const text = z.string().min(1).max(500);
const updateSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('device'), id: text, name: text, enabled: z.boolean() }),
    z.strictObject({ type: z.literal('key'), fingerprint: text, shared: z.boolean() }),
    z.strictObject({ type: z.literal('touchId'), enabled: z.boolean() }),
    z.strictObject({ type: z.literal('forget'), rule: text }),
]) satisfies z.ZodType<SshSharingUpdate>;
const answerSchema = z.strictObject({ allow: z.boolean(), remember: z.enum(['once', 'chat', 'always']) });

function titleOf(request: SshApprovalRequest): string {
    if (request.kind === 'signature') return m.main_ssh_sign({ device: request.deviceName });
    const user = request.user ?? '';
    return request.host ? m.main_ssh_log_in({ host: request.host, user }) : m.main_ssh_log_in_somewhere({ user });
}

export interface SshKeyLendingDeps {
    ipcMain: IpcMain;
    backends: BackendService;
    assertTrusted: (event: IpcMainInvokeEvent) => void;
    /** Windows that show the app's own page. */
    windows: () => BrowserWindow[];
    showApp: () => void;
}

/** Lends the SSH keys of this Mac to devices the user switched on, and gives the windows their settings and questions. */
export function startSshKeyLending({
    ipcMain,
    backends,
    assertTrusted,
    windows,
    showApp,
}: SshKeyLendingDeps): SshKeySharing {
    const send = (channel: string, value: unknown) => {
        for (const window of windows()) window.webContents.send(channel, value);
    };
    const home = app.getPath('home');
    const knownHosts = ['.ssh/known_hosts', '.ssh/known_hosts2']
        .map(file => path.join(home, file))
        .concat('/etc/ssh/ssh_known_hosts');
    const notifications = new Map<string, Notification>();

    const announce = (request: SshApprovalRequest) => {
        if (BrowserWindow.getFocusedWindow() || !Notification.isSupported()) return;
        const notification = new Notification({
            title: titleOf(request),
            body: m.main_ssh_device_asks({ device: request.deviceName, key: request.key.name }),
        });
        notification.on('click', showApp);
        notifications.set(request.id, notification);
        notification.show();
    };
    /** With every window closed there is no page to ask on. */
    const askWithoutWindow = async (request: SshApprovalRequest) => {
        const { response } = await dialog.showMessageBox({
            type: 'question',
            message: titleOf(request),
            detail: [
                m.main_ssh_device_asks({ device: request.deviceName, key: request.key.name }),
                ...(request.kind === 'login' && !request.known ? [m.main_ssh_unknown_server()] : []),
                ...(request.hostFingerprint ? [request.hostFingerprint] : []),
            ].join('\n'),
            buttons: [m.main_deny(), m.main_allow()],
            defaultId: 0,
            cancelId: 0,
            signal: AbortSignal.timeout(Math.max(0, request.expiresAt - Date.now())),
        });
        sharing.answer(request.id, { allow: response === 1, remember: 'once' });
    };

    const sharing = new SshKeySharing({
        store: new SshSharingStore(path.join(app.getPath('userData'), 'ssh-key-sharing.json')),
        backends,
        keys: new SshKeySources({ home }),
        serverName: (key, claimed) => knownServerName(knownHosts, key, claimed),
        touchId: {
            available: () => systemPreferences.canPromptTouchID(),
            ask: request =>
                systemPreferences.promptTouchID(
                    request.kind === 'signature'
                        ? m.main_ssh_touch_sign({ device: request.deviceName })
                        : m.main_ssh_touch_log_in({
                              host: request.host ?? request.hostFingerprint ?? '',
                              user: request.user ?? '',
                          })
                ),
        },
        focused: () => BrowserWindow.getFocusedWindow() !== null,
        changed: state => send(SSH_KEYS_CHANNELS.changed, state),
        requestsChanged: (requests, added) => {
            send(SSH_KEYS_CHANNELS.requestsChanged, requests);
            for (const [id, notification] of notifications)
                if (!requests.some(request => request.id === id)) {
                    notification.close();
                    notifications.delete(id);
                }
            if (!added) return;
            if (windows().length) announce(added);
            else void askWithoutWindow(added);
        },
    });

    const handle = (channel: string, answer: (...input: unknown[]) => unknown) =>
        ipcMain.handle(channel, (event, ...input: unknown[]) => {
            assertTrusted(event);
            return answer(...input);
        });
    handle(SSH_KEYS_CHANNELS.state, () => sharing.state());
    handle(SSH_KEYS_CHANNELS.update, input => sharing.update(updateSchema.parse(input)));
    handle(SSH_KEYS_CHANNELS.requests, () => sharing.requests());
    handle(SSH_KEYS_CHANNELS.answer, (id, input) => sharing.answer(text.parse(id), answerSchema.parse(input)));

    const focused = () => sharing.active();
    app.on('browser-window-focus', focused);
    app.on('will-quit', () => {
        app.off('browser-window-focus', focused);
        sharing.stop();
    });
    sharing.sync();
    return sharing;
}
