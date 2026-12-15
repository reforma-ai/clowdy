import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { app } from 'electron';

import { ComputerAccessStore, computerAppPermission } from './computerAccessSettings';
import { computerHelperFailed, recordComputerResult } from './diagnostics';

import type { ComputerAccessSettings, ComputerAccessUpdate, ComputerAppPermission } from '../../shared/computerAccess';

type Approval = ComputerAppPermission & { kind: 'app' | 'foreground' };
type Choice = 'deny' | 'session' | 'always';
interface AccessOptions {
    file: string;
    approve: (chatId: string, approval: Approval, signal: AbortSignal) => Promise<Choice>;
    changed: (settings: ComputerAccessSettings) => void;
}

interface Session {
    child: ChildProcessWithoutNullStreams;
    directory: string;
    allowed: Set<string>;
    denied: Set<string>;
    approval?: AbortController;
    pending?: { id: string; name: string; resolve: (result: unknown) => void; reject: (error: Error) => void };
    idle?: ReturnType<typeof setTimeout>;
}

/** One native server per chat: refs from one chat never select another chat's elements. */
export class NativeComputer {
    private readonly sessions = new Map<string, Session>();
    private readonly actions = new Map<string, string>();
    private readonly cancelled = new Set<string>();
    private readonly starting = new Set<string>();
    private readonly access: ComputerAccessStore;
    private generation = 0;
    constructor(
        private readonly executableOverride?: string,
        private readonly options?: AccessOptions
    ) {
        this.access = new ComputerAccessStore(options?.file);
    }

    get settings(): ComputerAccessSettings {
        return this.access.settings;
    }

    update(update: ComputerAccessUpdate): ComputerAccessSettings {
        const settings = this.settings;
        const next =
            'enabled' in update
                ? { ...settings, enabled: update.enabled }
                : { ...settings, alwaysAllowed: settings.alwaysAllowed.filter(app => app.id !== update.revoke) };
        if (next.enabled !== settings.enabled || next.alwaysAllowed.length !== settings.alwaysAllowed.length) {
            this.access.save(next);
            if (!next.enabled || 'revoke' in update) this.close('Computer Use settings changed');
            this.options?.changed(next);
        }
        return this.settings;
    }

    private save(settings: ComputerAccessSettings): void {
        this.access.save(settings);
        this.options?.changed(settings);
    }

    async execute(request: { chatId: string; actionId: string; name: string; arguments: string }): Promise<string> {
        if (process.platform !== 'darwin') throw new Error('Native computer control is available on macOS only');
        if (!this.settings.enabled) throw new Error('Computer Use is disabled in Clowdy Settings');
        const generation = this.generation;
        this.actions.set(request.actionId, request.chatId);
        let session = this.sessions.get(request.chatId);
        if (!session) {
            if (this.starting.has(request.chatId) || this.sessions.size + this.starting.size >= 8) {
                this.actions.delete(request.actionId);
                throw new Error('Too many native computer sessions are active');
            }
            this.starting.add(request.chatId);
            let directory: string;
            try {
                directory = await mkdtemp(path.join(tmpdir(), 'clowdy-native-'));
            } catch (error) {
                this.actions.delete(request.actionId);
                throw error;
            } finally {
                this.starting.delete(request.chatId);
            }
            if (this.cancelled.delete(request.actionId) || generation !== this.generation) {
                this.actions.delete(request.actionId);
                await rm(directory, { recursive: true, force: true });
                throw new Error('Computer action was cancelled');
            }
            const executable =
                this.executableOverride ??
                (app.isPackaged
                    ? path.join(process.resourcesPath, 'computer-use')
                    : path.join(app.getAppPath(), 'runtime', `darwin-${process.arch}`, 'computer-use'));
            const child = spawn(executable, [], {
                env: {
                    PATH: process.env.PATH,
                    HOME: process.env.HOME,
                    TMPDIR: process.env.TMPDIR,
                    LANG: process.env.LANG,
                    CLOWDY_NATIVE_HOST_PID: String(process.pid),
                    COMPUTER_USE_SUPPORT_DIR: directory,
                    COMPUTER_USE_BROWSER: '0',
                    COMPUTER_USE_PARK_WINDOWS: '0',
                    COMPUTER_USE_AGENT_CURSOR_NAME: 'ClowdyAgentCursor',
                    COMPUTER_USE_AGENT_CURSOR_BUNDLE_ID: 'app.clowdy.desktop.agent-cursor',
                },
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            session = { child, directory, allowed: new Set(), denied: new Set() };
            const current = session;
            this.sessions.set(request.chatId, current);
            child.stderr.resume();
            createInterface({ input: child.stdout }).on('line', line => {
                const pending = current.pending;
                if (!pending) return;
                if (Buffer.byteLength(line) > 4 * 1024 * 1024) {
                    computerHelperFailed();
                    this.stop(request.chatId, 'Computer response is too large');
                    return;
                }
                try {
                    const value = JSON.parse(line) as { id?: string; result?: unknown; error?: { message?: string } };
                    if (value.id !== pending.id) return;
                    current.pending = undefined;
                    if (value.error) pending.reject(new Error(value.error.message ?? 'Native computer action failed'));
                    else {
                        if (!requestedApproval(value.result)) recordComputerResult(pending.name, value.result);
                        pending.resolve(value.result);
                    }
                } catch {
                    computerHelperFailed();
                    this.stop(request.chatId, 'Invalid response from computer helper');
                }
            });
            child.on('error', () => {
                if (this.sessions.get(request.chatId) === current) {
                    computerHelperFailed();
                    this.stop(request.chatId, 'Computer helper could not start');
                }
            });
            child.stdin.on('error', () => {
                if (this.sessions.get(request.chatId) === current) {
                    computerHelperFailed();
                    this.stop(request.chatId, 'Computer helper input failed');
                }
            });
            child.on('exit', () => {
                if (this.sessions.get(request.chatId) === current) {
                    computerHelperFailed();
                    this.stop(request.chatId, 'Computer helper stopped');
                }
            });
        }
        if (session.pending || session.approval) {
            this.actions.delete(request.actionId);
            throw new Error('A computer action is already running');
        }
        clearTimeout(session.idle);
        const current = session;
        try {
            const args = JSON.parse(request.arguments) as unknown;
            let foreground: string | undefined;
            const asked = new Set<string>();
            for (;;) {
                const apps = this.settings.alwaysAllowed.map(app => app.id).concat([...current.allowed]);
                const result = await new Promise<unknown>((resolve, reject) => {
                    current.pending = { id: request.actionId, name: request.name, resolve, reject };
                    current.child.stdin.write(
                        `${JSON.stringify({
                            jsonrpc: '2.0',
                            id: request.actionId,
                            method: 'tools/call',
                            params: { name: request.name, arguments: args, clowdyAccess: { apps, foreground } },
                        })}\n`
                    );
                });
                const approval = requestedApproval(result);
                if (!approval) return JSON.stringify(result);
                const key = `${approval.kind}:${approval.id}`;
                if (current.denied.has(key))
                    throw new Error(`Permission to use ${approval.name} was declined for this session`);
                if (asked.has(key) || asked.size >= 2) throw new Error('The Computer Use target could not be verified');
                asked.add(key);
                const signal = new AbortController();
                current.approval = signal;
                try {
                    const choice = await this.options?.approve(request.chatId, approval, signal.signal);
                    if (
                        signal.signal.aborted ||
                        this.sessions.get(request.chatId) !== current ||
                        !this.settings.enabled
                    )
                        throw new Error('Computer action was cancelled');
                    if (!choice || choice === 'deny') {
                        current.denied.add(key);
                        throw new Error(`Permission to use ${approval.name} was declined`);
                    }
                    if (approval.kind === 'foreground') {
                        foreground = approval.id;
                    } else if (choice === 'always') {
                        const { id, name } = approval;
                        const settings = this.settings;
                        if (!settings.alwaysAllowed.some(app => app.id === id))
                            this.save({ ...settings, alwaysAllowed: [...settings.alwaysAllowed, { id, name }] });
                    } else {
                        current.allowed.add(approval.id);
                    }
                } finally {
                    current.approval = undefined;
                }
            }
        } finally {
            this.actions.delete(request.actionId);
            this.cancelled.delete(request.actionId);
            if (this.sessions.get(request.chatId) === current) {
                current.idle = setTimeout(() => this.stop(request.chatId, 'Computer session expired'), 30 * 60 * 1000);
                current.idle.unref();
            }
        }
    }

    cancel(actionId: string): void {
        const chatId = this.actions.get(actionId);
        if (chatId) {
            this.cancelled.add(actionId);
            this.stop(chatId, 'Computer action was cancelled');
        }
    }

    stop(chatId: string, reason: string): void {
        const session = this.sessions.get(chatId);
        if (!session) return;
        this.sessions.delete(chatId);
        clearTimeout(session.idle);
        session.approval?.abort();
        session.pending?.reject(new Error(reason));
        session.pending = undefined;
        const remove = () => void rm(session.directory, { recursive: true, force: true });
        if (session.child.exitCode !== null || session.child.signalCode !== null) remove();
        else {
            session.child.once('close', remove);
            session.child.kill();
        }
    }

    close(reason = 'Computer desktop disconnected'): void {
        this.generation++;
        for (const chatId of this.sessions.keys()) this.stop(chatId, reason);
    }
}

function requestedApproval(result: unknown): Approval | undefined {
    if (!result || typeof result !== 'object') return;
    const { isError, approval } = result as { isError?: unknown; approval?: unknown };
    if (isError !== true || !approval || typeof approval !== 'object') return;
    const { kind } = approval as Record<string, unknown>;
    const app = computerAppPermission(approval);
    if (app && (kind === 'app' || kind === 'foreground')) return { ...app, kind };
}
