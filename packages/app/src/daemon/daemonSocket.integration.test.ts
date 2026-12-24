import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { HttpTransport } from './httpTransport';
import { openBrowserSocket } from './interactiveSocket';

import type { ClowdyEvent, CommandResult, Project } from '@clowdy/protocol';
import type { FeedStatus } from './transport';

/**
 * The desktop transport against a real daemon: the daemon's own test harness (temporary data folder, fake agents, a random loopback port) runs
 * under Bun in a child process, and the production `HttpTransport` talks to it with Node's `WebSocket` and `fetch`. No live app or data.
 */

const HELPERS = fileURLToPath(new URL('../../../../apps/daemon/test/helpers.ts', import.meta.url));
const LAUNCHER = `
const { startHarness, restartHarness, cleanTempDirs } = await import(${JSON.stringify(HELPERS)});
let h = await startHarness();
const say = value => console.log(JSON.stringify(value));
say({ url: h.url, token: h.config.token });
const lines = (await import('node:readline')).createInterface({ input: process.stdin });
lines.on('line', async line => {
    if (line === 'stop') { await h.stop(); say({ stopped: true }); }
    if (line === 'start') { h = await restartHarness(h); say({ url: h.url, token: h.config.token }); }
});
lines.on('close', async () => { await h.stop().catch(() => undefined); cleanTempDirs(); process.exit(0); });
`;

function hasBun(): boolean {
    try {
        execFileSync('bun', ['--version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

class Daemon {
    readonly #child: ChildProcessWithoutNullStreams;
    readonly #answers: Array<(value: any) => void> = [];
    readonly #lines: unknown[] = [];

    constructor(cwd: string) {
        this.#child = spawn('bun', ['-e', LAUNCHER], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
        createInterface({ input: this.#child.stdout }).on('line', line => {
            let value: unknown;
            try {
                value = JSON.parse(line);
            } catch {
                return;
            }
            const answer = this.#answers.shift();
            if (answer) answer(value);
            else this.#lines.push(value);
        });
        this.#child.stderr.on('data', () => undefined);
    }

    next<T>(): Promise<T> {
        const waiting = this.#lines.shift();
        if (waiting !== undefined) return Promise.resolve(waiting as T);
        return new Promise(resolve => this.#answers.push(resolve));
    }

    async stop(): Promise<void> {
        this.#child.stdin.write('stop\n');
        await this.next();
    }

    async start(): Promise<{ url: string; token: string }> {
        this.#child.stdin.write('start\n');
        return this.next();
    }

    async close(): Promise<void> {
        const exited = new Promise(resolve => this.#child.once('exit', resolve));
        this.#child.stdin.end();
        await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]);
        this.#child.kill();
    }
}

const command = (type: string, fields: Record<string, unknown>) =>
    ({ type, ...fields, requestId: crypto.randomUUID() }) as never;

describe.skipIf(!hasBun())('HttpTransport against a real daemon', () => {
    const repo = fileURLToPath(new URL('../../../..', import.meta.url));
    let daemon: Daemon;
    let address: { url: string; token: string };
    let folder: string;
    const transports: HttpTransport[] = [];
    const open = () => {
        const transport = new HttpTransport(address);
        transports.push(transport);
        return transport;
    };

    beforeAll(async () => {
        daemon = new Daemon(repo);
        address = await daemon.next();
        folder = mkdtempSync(join(tmpdir(), 'clowdy-socket-'));
    }, 60_000);
    afterEach(() => {
        for (const transport of transports.splice(0)) transport.close();
    });
    afterAll(async () => {
        await daemon?.close();
        rmSync(folder, { recursive: true, force: true });
    });

    it('answers interactive reads over the socket exactly as HTTP does', async () => {
        const transport = open();
        const http = async (path: string) =>
            (
                await fetch(`${address.url}${path}`, {
                    headers: { authorization: `Bearer ${address.token}`, 'x-clowdy-protocol': '2' },
                })
            ).json();

        const snapshot = await transport.getRootSnapshot();
        expect(snapshot).toEqual(await http('/v1/snapshot'));
        expect(await transport.getAgents()).toEqual(await http('/v1/agents'));
        // A spread of the routes the app reads: each is served on the socket (a route the daemon left off its list fails here).
        const results = await Promise.allSettled([
            transport.getProjectsInfo(),
            transport.getSkills(),
            transport.listTerminals(),
            transport.getPowerSettings(),
            transport.getBrowserSettings(),
            transport.getArchiveRetention(),
            transport.getPullRequestAttribution(),
            transport.getDatabaseInfo(),
        ]);
        expect(results.filter(result => result.status === 'rejected')).toEqual([]);
        expect(await transport.getHealth()).toMatchObject({ ok: true, protocol: 2 });
    });

    it('runs a command once per request id, reads the project it made, its folder and git, and follows the feed in order', async () => {
        const sockets: WebSocket[] = [];
        const transport = new HttpTransport({
            ...address,
            openSocket: (url, protocols) => {
                const socket = openBrowserSocket(url, protocols);
                sockets.push(socket as unknown as WebSocket);
                return socket;
            },
        });
        transports.push(transport);
        const { cursor } = await transport.getRootSnapshot();
        const events: ClowdyEvent[] = [];
        const statuses: FeedStatus[] = [];
        const stop = transport.subscribe(
            cursor,
            event => events.push(event),
            status => statuses.push(status)
        );
        const add = command('project.add', { folders: [folder] });
        const first = (await transport.command(add)) as CommandResult & { data: { project: Project } };
        const again = await transport.command(add);
        expect(first.ok).toBe(true);
        expect(again).toEqual(first);

        const project = first.data.project;
        const folderId = project.folders[0]!.id;
        expect((await transport.getProjectSnapshot(project.id)).project.id).toBe(project.id);
        expect(await transport.fileSystem(project.id, folderId).list()).toEqual([]);
        expect(await transport.getGitStatus(project.id, { folderId })).toMatchObject({ isRepository: false });
        await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: 5000 });
        expect(statuses[0]).toBe('connected');
        const cursors = events.map(event => event.cursor);
        expect(cursors).toEqual([...cursors].sort((a, b) => a - b));
        expect(new Set(cursors).size).toBe(cursors.length);
        expect(cursors[0]).toBeGreaterThan(cursor);
        expect(sockets).toHaveLength(2);
        transport.setToken(address.token);
        transport.wake();
        expect(await transport.getGitStatus(project.id, { folderId })).toMatchObject({ isRepository: false });
        expect(sockets).toHaveLength(2);
        stop();
        transport.close();
        await vi.waitFor(() => expect(sockets.map(socket => socket.readyState)).toEqual([3, 3]));
    });

    it('cancels a request the caller no longer wants', async () => {
        const transport = open();
        const controller = new AbortController();
        const pending = transport.getItems({ chatId: 'cht_missing' }, 0, controller.signal);
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        // The session is fine after it.
        expect((await transport.getRootSnapshot()).cursor).toBeGreaterThanOrEqual(0);
    });

    it('asks for a resync from a cursor ahead of the daemon', async () => {
        const transport = open();
        const { cursor } = await transport.getRootSnapshot();
        const statuses: FeedStatus[] = [];
        transport.subscribe(
            cursor + 1000,
            () => undefined,
            status => statuses.push(status)
        );
        await vi.waitFor(() => expect(statuses).toEqual(['resync']), { timeout: 5000 });
    });

    it('reconnects after the daemon restarts and resumes the feed from the last applied cursor without a gap', async () => {
        const transport = open();
        const { cursor } = await transport.getRootSnapshot();
        const cursors: number[] = [];
        const statuses: FeedStatus[] = [];
        transport.subscribe(
            cursor,
            event => cursors.push(event.cursor),
            status => statuses.push(status)
        );
        await vi.waitFor(() => expect(statuses).toContain('connected'), { timeout: 5000 });
        await transport.command(command('project.add', { name: 'Before restart' }));
        await vi.waitFor(() => expect(cursors.length).toBeGreaterThan(0), { timeout: 5000 });

        await daemon.stop();
        await vi.waitFor(() => expect(statuses.at(-1)).toBe('reconnecting'), { timeout: 5000 });
        // Transient open failures retain queued requests; callers can still cancel while offline.
        await expect(transport.getItems({ chatId: 'cht_missing' }, 0, AbortSignal.timeout(100))).rejects.toMatchObject({
            name: 'TimeoutError',
        });

        address = await daemon.start();
        transport.setAddress(address);
        await transport.command(command('project.add', { name: 'After restart' }));
        await vi.waitFor(() => expect(statuses.at(-1)).toBe('connected'), { timeout: 15_000 });
        const head = (await transport.getRootSnapshot()).cursor;
        await vi.waitFor(() => expect(cursors.at(-1)).toBe(head), { timeout: 5000 });
        // Every event after the subscription's cursor, once and in order: nothing lost or repeated across the restart.
        expect(cursors[0]).toBe(cursor + 1);
        expect(cursors).toEqual(Array.from({ length: head - cursor }, (_, index) => cursor + 1 + index));
    }, 60_000);
});
