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
    z.strictObject({ type: z.literal('enabled'), enabled: z.boolean() }),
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

/** The question in words, for a dialog that has only text. */
function detailOf({ kind, namespace, known, verified, origin, command, ...request }: SshApprovalRequest): string {
    const place = {
        git: m.desktop_ssh_ask_clowdy_git,
        terminal: m.desktop_ssh_ask_terminal,
        chat: m.desktop_ssh_ask_chat,
    }[origin.kind]();
    const lines = [
        m.main_ssh_device_asks({ device: request.deviceName, key: request.key.name }),
        kind === 'signature' && namespace !== 'git' && m.desktop_ssh_ask_sign({ namespace: namespace ?? '' }),
        origin.title ? `${place}: ${origin.title}` : place,
        command && `${m.desktop_ssh_ask_command()}: ${command}`,
        request.hostFingerprint && `${m.desktop_ssh_ask_fingerprint()}: ${request.hostFingerprint}`,
        kind === 'login' && !verified && m.desktop_ssh_ask_unverified_server(),
        kind === 'login' && verified && !known && m.desktop_ssh_ask_unknown_server(),
    ];
    return lines.filter(Boolean).join('\n');
}

/** What Touch ID is asked for. A name only the device gave does not go there, where nothing says so. */
function touchIdText(request: SshApprovalRequest): string {
    const { kind, known, host, hostFingerprint, user = '' } = request;
    if (kind === 'signature') return m.main_ssh_touch_sign({ device: request.deviceName });
    const server = known ? host : hostFingerprint;
    return server ? m.main_ssh_touch_log_in({ host: server, user }) : m.main_ssh_touch_log_in_somewhere({ user });
}

export interface SshKeyLendingDeps {
    ipcMain: IpcMain;
    backends: BackendService;
    assertTrusted: (event: IpcMainInvokeEvent) => void;
    /** Windows that show the app's own page. */
    windows: () => BrowserWindow[];
    showApp: () => void;
}

/** Lends the SSH keys of this Mac to the user's own devices once that is switched on, and gives the windows their settings and questions. */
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
        // The last one has the servers whose key the user confirmed when adding them as SSH devices.
        .concat('/etc/ssh/ssh_known_hosts', path.join(app.getPath('userData'), 'remote', 'known_hosts'));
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
            detail: detailOf(request),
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
            ask: request => systemPreferences.promptTouchID(touchIdText(request)),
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
