import { afterAll, expect, it, spyOn } from 'bun:test';
import { BROWSER_CONTRACT_VERSION } from '@clowdy/protocol';

import { cleanTempDirs, startHarness, toolDeps } from '../../test/helpers';
import { getProject } from '../db/projects';
import { toolsFor } from '../runs/tools';
import { BrowserBroker } from './broker';
import { HostedAdmission } from './hostedAdmission';

import type { BrowserConnection } from './broker';
import type { HostedAdmissionTarget } from './hostedAdmission';

afterAll(cleanTempDirs);
async function fixture() {
    const h = await startHarness();
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const run = h.daemon.services.runs.createRun({
        project: getProject(h.store.db, project.id)!,
        role: 'orchestrator',
        chatId: chat.id,
        summary: 'Admission fixture',
    });
    const owner = { runId: run.id, chatId: chat.id };
    const broker = new BrowserBroker(30_000, h.store);
    let execution = 'turn-1';
    let authority = 'pairing-1';
    let opens = 0;
    let url = 'https://example.test/';
    const actions: string[] = [];
    let onAction: ((type: string) => void) | undefined;
    const lifetime = new AbortController();
    const connection: BrowserConnection = {
        close() {},
        send(message) {
            if (message.type !== 'action') return;
            actions.push(message.action.type);
            onAction?.(message.action.type);
            if (message.action.type === 'context')
                broker.reply(connection, message.leaseId, message.actionId, {
                    generation: '00000000-0000-4000-8000-000000000001',
                    top: {
                        kind: 'site',
                        origin: new URL(url).origin,
                        generation: '00000000-0000-4000-8000-000000000001',
                    },
                    frames: [],
                    complete: false,
                });
            else {
                if (message.action.type === 'navigate' && message.action.url) url = message.action.url;
                broker.reply(connection, message.leaseId, message.actionId, {
                    url,
                    title: 'Fixture',
                    generation: 1,
                    tabId: 'exact-tab',
                    ...(message.action.type === 'observe' && { text: 'Scoped page' }),
                });
            }
        },
    };
    const target: HostedAdmissionTarget = {
        kind: 'hosted',
        source: 'worker',
        executionId: execution,
        authorityGeneration: authority,
        owner,
        projectId: project.id,
        daemonId: 'daemon-1',
        place: { folderId: getProject(h.store.db, project.id)!.folders[0].id },
        actor: {
            owner: true,
            userId: 'owner-1',
            backendId: 'backend-1',
            workerScope: { backendId: 'backend-1', machineId: 'machine-1', spaceIds: new Set(['space-1']) },
        },
        enrollmentId: 'machine-1',
        lifetime: lifetime.signal,
        sessionId: 'exact-session',
        tabId: 'exact-tab',
        url,
        checkAuthority: async () => {
            if (authority !== target.authorityGeneration) throw new Error('Enrollment replaced');
        },
        open: async intent => {
            opens++;
            url = intent.kind === 'create' ? intent.url : target.url!;
            const result = await broker.openAttached(owner, project.id, url, lifetime.signal, connection, {
                type: 'hello',
                version: BROWSER_CONTRACT_VERSION,
                actions: ['open', 'navigate', 'context', 'observe'],
            });
            return { ...result, release: () => broker.releaseAttachment(connection) };
        },
    };
    const runtime = { daemonId: 'daemon-1', currentExecution: () => execution, select: async () => target };
    return {
        h,
        run,
        broker,
        owner,
        target,
        runtime,
        actions,
        lifetime,
        opens: () => opens,
        setAction: (callback: typeof onAction) => {
            onAction = callback;
        },
        resume: () => {
            execution = 'turn-2';
        },
        rePair: () => {
            authority = 'pairing-2';
        },
        close: async () => {
            broker.stop();
            await h.stop();
        },
    };
}

it('passes trusted admission through toolsFor and navigates the held tab', async () => {
    const f = await fixture();
    const approval = spyOn(f.h.daemon.services.runs, 'approveSite').mockResolvedValue(true);
    try {
        const tool = toolsFor(
            { ...toolDeps(f.h.daemon.services), browser: f.broker, browserAdmission: f.runtime },
            f.run,
            'default'
        ).find(tool => tool.name === 'computer_js')!;
        expect(
            String(
                await tool.execute(
                    { title: 'Open', code: 'await tab.goto("https://example.test/"); return await tab.getAXState()' },
                    new AbortController().signal
                )
            )
        ).toContain('Scoped page');
        await tool.execute(
            { title: 'Navigate', code: 'await tab.goto("https://example.test/next"); return await tab.getAXState()' },
            new AbortController().signal
        );
        expect(f.opens()).toBe(1);
        expect(f.actions).toContain('navigate');
    } finally {
        approval.mockRestore();
        await f.close();
    }
});

it.each(['actor', 'principal', 'daemon', 'execution', 'place', 'selection', 'direct'] as const)(
    'refuses invalid trusted scope %s',
    async invalid => {
        const f = await fixture();
        try {
            if (invalid === 'actor') f.target.actor = { ...f.target.actor, owner: false };
            if (invalid === 'principal') f.target.actor = { ...f.target.actor, userId: undefined };
            if (invalid === 'daemon') f.target.daemonId = 'other-daemon';
            if (invalid === 'execution') f.resume();
            if (invalid === 'place') f.target.place = { folderId: 'other-folder' };
            if (invalid === 'selection') f.target.sessionId = undefined;
            if (invalid === 'direct') f.target.actor = { ...f.target.actor, workerScope: undefined };
            await expect(
                new HostedAdmission(f.h.store, f.runtime).select(
                    f.owner,
                    { kind: 'attach-selected' },
                    new AbortController().signal
                )
            ).rejects.toThrow();
            expect(f.opens()).toBe(0);
        } finally {
            await f.close();
        }
    }
);

it('revalidates turn and same-ID enrollment after selection', async () => {
    const f = await fixture();
    try {
        const selected = await new HostedAdmission(f.h.store, f.runtime).select(
            f.owner,
            { kind: 'create', url: 'https://example.test/' },
            new AbortController().signal
        );
        if (selected.kind !== 'hosted') throw new Error('Expected hosted');
        f.rePair();
        await expect(selected.open()).rejects.toThrow('Enrollment replaced');
        f.resume();
        await expect(selected.open()).rejects.toThrow('unavailable');
        expect(f.opens()).toBe(0);
    } finally {
        await f.close();
    }
});

it('denies create before resolving or opening a target through the ordinary tool', async () => {
    const f = await fixture();
    let selected = 0;
    const approval = spyOn(f.h.daemon.services.runs, 'approveSite').mockResolvedValue(false);
    try {
        const runtime = {
            ...f.runtime,
            select: async () => {
                selected++;
                return f.target;
            },
        };
        const tool = toolsFor(
            { ...toolDeps(f.h.daemon.services), browser: f.broker, browserAdmission: runtime },
            f.run,
            'default'
        ).find(tool => tool.name === 'computer_js')!;
        await expect(
            tool.execute(
                { title: 'Denied', code: 'await tab.goto("https://example.test/")' },
                new AbortController().signal
            )
        ).rejects.toThrow('denied');
        expect(selected).toBe(0);
        expect(f.opens()).toBe(0);
    } finally {
        approval.mockRestore();
        await f.close();
    }
});

it('keeps failed hosted selection unavailable when the provider later suggests native', async () => {
    const f = await fixture();
    let calls = 0;
    const runtime = {
        ...f.runtime,
        select: async () => {
            calls++;
            if (calls === 1) throw new Error('ambiguous');
            return { kind: 'native' as const };
        },
    };
    try {
        const admission = new HostedAdmission(f.h.store, runtime);
        await expect(
            admission.select(f.owner, { kind: 'attach-selected' }, new AbortController().signal)
        ).rejects.toThrow('ambiguous');
        await expect(
            admission.select(f.owner, { kind: 'attach-selected' }, new AbortController().signal)
        ).rejects.toThrow('unavailable');
        expect(calls).toBe(1);
    } finally {
        await f.close();
    }
});

it('releases an idle admitted grant immediately when its execution lifetime ends', async () => {
    const f = await fixture();
    try {
        const selected = await new HostedAdmission(f.h.store, f.runtime).select(
            f.owner,
            { kind: 'attach-selected' },
            new AbortController().signal
        );
        if (selected.kind !== 'hosted') throw new Error('Expected hosted');
        const opened = await selected.open();
        expect(f.broker.valid(f.owner, opened.leaseId)).toBe(true);
        f.lifetime.abort();
        expect(f.broker.valid(f.owner, opened.leaseId)).toBe(false);
    } finally {
        await f.close();
    }
});

it('suppresses action results if enrollment changes during a read', async () => {
    const f = await fixture();
    const approval = spyOn(f.h.daemon.services.runs, 'approveSite').mockResolvedValue(true);
    try {
        f.setAction(type => {
            if (type === 'observe') f.rePair();
        });
        const tool = toolsFor(
            { ...toolDeps(f.h.daemon.services), browser: f.broker, browserAdmission: f.runtime },
            f.run,
            'default'
        ).find(tool => tool.name === 'computer_js')!;
        await expect(
            tool.execute(
                { title: 'Read', code: 'await tab.goto("https://example.test/"); return await tab.getAXState()' },
                new AbortController().signal
            )
        ).rejects.toThrow('admission');
        expect(f.opens()).toBe(1);
    } finally {
        approval.mockRestore();
        await f.close();
    }
});

it('refuses a selected scope that becomes stale while origin approval waits', async () => {
    const f = await fixture();
    const approval = spyOn(f.h.daemon.services.runs, 'approveSite').mockImplementation(async () => {
        f.resume();
        return true;
    });
    try {
        const tool = toolsFor(
            { ...toolDeps(f.h.daemon.services), browser: f.broker, browserAdmission: f.runtime },
            f.run,
            'default'
        ).find(tool => tool.name === 'computer_js')!;
        await expect(
            tool.execute({ title: 'Attach', code: 'await tab.attachSelected()' }, new AbortController().signal)
        ).rejects.toThrow('unavailable');
        expect(f.opens()).toBe(0);
    } finally {
        approval.mockRestore();
        await f.close();
    }
});

it.each(['await tab.getAXState()', 'await cua.listTabs()', 'await cua.getBrowser()'])(
    'refuses initial browser routing bypass before explicit intent: %s',
    async code => {
        const f = await fixture();
        let desktopMessages = 0;
        f.broker.connect({
            send: () => {
                desktopMessages++;
            },
            close() {},
        });
        try {
            const tool = toolsFor(
                { ...toolDeps(f.h.daemon.services), browser: f.broker, browserAdmission: f.runtime },
                f.run,
                'default'
            ).find(tool => tool.name === 'computer_js')!;
            await expect(
                tool.execute({ title: 'No implicit route', code }, new AbortController().signal)
            ).rejects.toThrow('Choose a browser target');
            expect(desktopMessages).toBe(0);
            expect(f.opens()).toBe(0);
        } finally {
            await f.close();
        }
    }
);

it.each(['validator', 'lifetime'])('refuses a replaced captured %s', async replaced => {
    const f = await fixture();
    try {
        const selected = await new HostedAdmission(f.h.store, f.runtime).select(
            f.owner,
            { kind: 'attach-selected' },
            new AbortController().signal
        );
        if (selected.kind !== 'hosted') throw new Error('Expected hosted');
        if (replaced === 'validator') f.target.checkAuthority = async () => {};
        else f.target.lifetime = new AbortController().signal;
        await expect(selected.open()).rejects.toThrow('changed');
        expect(f.opens()).toBe(0);
    } finally {
        await f.close();
    }
});

it('attaches the exact trusted selected URL and tab without navigating or creating a replacement', async () => {
    const f = await fixture();
    f.target.url = 'https://manual.example.test/already?keep=1';
    const session = f.target.sessionId;
    const tab = f.target.tabId;
    const approval = spyOn(f.h.daemon.services.runs, 'approveSite').mockResolvedValue(true);
    const opening = spyOn(f.target, 'open');
    try {
        const tool = toolsFor(
            { ...toolDeps(f.h.daemon.services), browser: f.broker, browserAdmission: f.runtime },
            f.run,
            'default'
        ).find(tool => tool.name === 'computer_js')!;
        const result = await tool.execute(
            { title: 'Attach manual tab', code: 'await tab.attachSelected(); return await tab.getAXState()' },
            new AbortController().signal
        );
        expect(String(result)).toContain('Scoped page');
        expect(opening.mock.calls[0]?.[0]).toEqual({ kind: 'attach-selected' });
        expect(approval.mock.calls.map(call => call[1])).toContain('https://manual.example.test');
        expect(f.opens()).toBe(1);
        expect(f.actions).not.toContain('navigate');
        expect({ session: f.target.sessionId, tab: f.target.tabId, url: f.target.url }).toEqual({
            session,
            tab,
            url: 'https://manual.example.test/already?keep=1',
        });
    } finally {
        opening.mockRestore();
        approval.mockRestore();
        await f.close();
    }
});

it('redacts retained browser logs when authority changes during asynchronous error recovery', async () => {
    const f = await fixture();
    const approval = spyOn(f.h.daemon.services.runs, 'approveSite').mockResolvedValue(true);
    let reads = 0;
    f.setAction(type => {
        if (type === 'observe' && ++reads === 2) f.rePair();
    });
    try {
        const tool = toolsFor(
            { ...toolDeps(f.h.daemon.services), browser: f.broker, browserAdmission: f.runtime },
            f.run,
            'default'
        ).find(tool => tool.name === 'computer_js')!;
        let failure: unknown;
        try {
            await tool.execute(
                {
                    title: 'Recovery fence',
                    code: 'await tab.goto("https://example.test/"); log(await tab.getAXState()); await tab.goto("https://example.test/next"); throw new Error("script failure")',
                },
                new AbortController().signal
            );
        } catch (error) {
            failure = error;
        }
        expect(reads).toBe(2);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toContain('admission');
        expect((failure as Error).message).not.toContain('Scoped page');
    } finally {
        approval.mockRestore();
        await f.close();
    }
});
