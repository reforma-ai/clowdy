import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { STOPPED_TOOL } from '@clowdy/protocol';

import { probeAgent } from '../src/engine/acp/probe';
import { AcpSession } from '../src/engine/acp/session';
import { spawnInOwnGroup } from '../src/engine/process';
import { claude } from '../src/providers/claude';
import { pi } from '../src/providers/pi';
import { alive, collect, PROTOCOLS, rig, textOf, tool, types, until } from './acp-helpers';

import type { ApprovalDecision, BackgroundItem } from '@clowdy/protocol';
import type { AgentProtocol } from '../src/engine/acp/catalog';
import type { ApprovalRequest, Approver, EngineEvent, EngineSession, NativeToolDeny } from '../src/engine/types';
import type { Rig } from './acp-helpers';

let current: Rig | undefined;
/** The protocol the scenarios being run speak: `use` starts the fake agent of that protocol. */
let speaking: AgentProtocol = 'v1';

const use = (options?: Parameters<typeof rig>[0]) => (current = rig({ protocol: speaking, ...options }));

/**
 * Registers the scenarios of `body` once for each protocol of the engine, so what they check holds for both layers. `body` is given the protocol,
 * for a scenario that is one protocol's own (`test.skipIf(protocol === 'v2')`).
 */
function eachProtocol(name: string, body: (protocol: AgentProtocol) => void): void {
    for (const protocol of PROTOCOLS) {
        describe(`${name} over ${protocol}`, () => {
            beforeEach(() => {
                speaking = protocol;
            });
            afterEach(() => {
                speaking = 'v1';
            });

            body(protocol);
        });
    }
}

afterEach(() => {
    current?.stop();
    current = undefined;
});

describe('Pi extension prompts', () => {
    test.each([1, 2])('cancels a selection with %s choices without choosing for the user', async count => {
        const runtime = use({ protocol: 'v1', permission: { preset: 'full', answer: 'ask' } });
        const resolve = runtime.registry.resolve.bind(runtime.registry);
        runtime.registry.resolve = async id => {
            const found = await resolve(id);
            return found.ok
                ? { ok: true, agent: { ...found.agent, cancelPermissionRequest: pi.spec.cancelPermissionRequest } }
                : found;
        };
        const approve = mock(async () => 'allow_once' as const);
        const { session } = runtime.start(`pi-select ${count}`, { approve });
        const events = await collect(session);
        await session.close();
        expect(textOf(events)).toBe('permission: cancelled');
        expect(approve).not.toHaveBeenCalled();
    });

    test('keeps extension confirmations as approval requests', async () => {
        const runtime = use({ protocol: 'v1', permission: { preset: 'full', answer: 'ask' } });
        const resolve = runtime.registry.resolve.bind(runtime.registry);
        runtime.registry.resolve = async id => {
            const found = await resolve(id);
            return found.ok
                ? { ok: true, agent: { ...found.agent, cancelPermissionRequest: pi.spec.cancelPermissionRequest } }
                : found;
        };
        const { session } = runtime.start('perm other {"toolCallId":"pi-ui-confirm","rawInput":{"method":"confirm"}}', {
            approve: async () => 'allow_once',
        });
        const events = await collect(session);
        await session.close();
        expect(textOf(events)).toBe('permission: once');
    });
});

eachProtocol('provider permission policy', () => {
    test('starts the agent without its own question tool, after everything else its environment has', async () => {
        const runtime = use({ agentEnv: { OWN_TOOLS: 'a' } });
        const resolve = runtime.registry.resolve.bind(runtime.registry);
        runtime.registry.resolve = async id => {
            const found = await resolve(id);
            return found.ok
                ? {
                      ok: true,
                      agent: { ...found.agent, withoutQuestionTool: env => ({ OWN_TOOLS: `${env.OWN_TOOLS},b` }) },
                  }
                : found;
        };
        const { session } = runtime.start('env OWN_TOOLS');
        const events = await collect(session);
        await session.close();
        expect(textOf(events)).toBe('OWN_TOOLS=a,b');
    });

    test('cancels a matching request before automatic approval', async () => {
        const runtime = use({ permission: { preset: 'full', answer: 'allow' } });
        const resolve = runtime.registry.resolve.bind(runtime.registry);
        runtime.registry.resolve = async id => {
            const found = await resolve(id);
            return found.ok
                ? {
                      ok: true,
                      agent: {
                          ...found.agent,
                          cancelPermissionRequest: request => request.toolCall.title === 'Cancel me',
                      },
                  }
                : found;
        };
        const { session } = runtime.start('perm other {"title":"Cancel me"}');
        const events = await collect(session);
        await session.close();
        expect(textOf(events)).toBe('permission: cancelled');
    });
});

test('verified close waits for a process whose spawn is still in flight', async () => {
    const runtime = use();
    const entered = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const session = new AcpSession(
        { cwd: process.cwd(), prompt: 'say hello', tools: [], signal: new AbortController().signal },
        {
            agentId: 'fake-acp',
            registry: runtime.registry,
            bridge: runtime.bridge,
            env: process.env,
            costs: new Map(),
            downgraded: new Set(),
            clientVersion: 'test',
            spawn: async spec => {
                const process = await spawnInOwnGroup(spec);
                entered.resolve(process.pid);
                await release.promise;
                return process;
            },
        }
    );
    const events = collect(session);
    const pid = await entered.promise;
    let closed = false;
    const closing = session.close({ ensureStopped: true }).then(() => {
        closed = true;
    });
    await Bun.sleep(30);
    expect(closed).toBe(false);
    release.resolve();
    await closing;
    await events;
    expect(alive(pid)).toBe(false);
});

test.each([true, false])('uses non-login Codex commands only with the Clowdy CLI attached (%s)', async connected => {
    const shim = { dir: '/tmp/clowdy-shim', command: '/tmp/clowdy-shim/clowdy' };
    const runtime = use({ agentEnv: { CODEX_CONFIG: '{"model":"test","allow_login_shell":true}' }, shim });
    const resolve = runtime.registry.resolve.bind(runtime.registry);
    runtime.registry.resolve = async id => {
        const found = await resolve(id);
        return found.ok ? { ok: true, agent: { ...found.agent, id: 'codex' } } : found;
    };
    const cliTool = { ...tool('git_post_commit', async () => 'ok'), cli: {} };
    const { session } = runtime.start('env CODEX_CONFIG', { tools: connected ? [cliTool] : [] });
    const events = await collect(session);
    await session.close();

    expect(JSON.parse(textOf(events).replace(/^CODEX_CONFIG=/, ''))).toEqual({
        model: 'test',
        allow_login_shell: !connected,
    });
});

eachProtocol('a turn on an ACP agent', protocol => {
    test.each([true, false])('forwards negotiated image capability to its tool bridge: %s', async capable => {
        const runtime = use({ agentEnv: { FAKE_ACP_IMAGES: capable ? '1' : '0' } });
        const capabilities: boolean[] = [];
        const register = runtime.bridge.register.bind(runtime.bridge);
        spyOn(runtime.bridge, 'register').mockImplementation((...args) => {
            const access = register(...args);
            const update = access.setImageCapability.bind(access);
            access.setImageCapability = value => {
                capabilities.push(value);
                update(value);
            };
            return access;
        });
        const { session } = runtime.start('say ok', { tools: [tool('sample', async () => 'ok')] });
        const events = await collect(session);
        await session.close();
        expect(textOf(events)).toBe('ok');
        expect(capabilities).toEqual([capable]);
    });
    test.each([true, false])('sends image blocks only when the agent advertises image support: %s', async capable => {
        const folder = mkdtempSync(join(tmpdir(), 'clowdy-prompt-image-'));
        const path = join(folder, 'image.png');
        const log = join(folder, 'blocks');
        const bytes = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=',
            'base64'
        );
        writeFileSync(path, bytes);
        try {
            const { session } = use({
                agentEnv: { FAKE_ACP_IMAGES: capable ? '1' : '0', FAKE_ACP_IMAGE_LOG: log },
            }).start('say ok', {
                files: [{ path, mediaType: 'image/png', size: bytes.length }],
            });
            const events = await collect(session);
            await session.close();
            expect(textOf(events)).toContain('ok');
            expect(JSON.parse(readFileSync(log, 'utf8').trim())).toEqual(
                capable
                    ? ['text', 'text', `image:image/png:${createHash('sha256').update(bytes).digest('hex')}`]
                    : ['text']
            );
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });
    test.each([true, false])('delivers browser comment images or rejects unsupported capability: %s', async capable => {
        const folder = mkdtempSync(join(tmpdir(), 'clowdy-comment-image-'));
        const path = join(folder, 'image.png');
        const log = join(folder, 'blocks');
        const bytes = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=',
            'base64'
        );
        writeFileSync(path, bytes);
        try {
            const { session } = use({
                agentEnv: { FAKE_ACP_IMAGES: capable ? '1' : '0', FAKE_ACP_IMAGE_LOG: log },
            }).start('say ok', {
                files: [{ path, mediaType: 'image/png', size: bytes.length, annotation: true }],
            });
            const events = await collect(session);
            await session.close();
            if (capable) {
                expect(textOf(events)).toContain('ok');
                expect(JSON.parse(readFileSync(log, 'utf8').trim())).toEqual([
                    'text',
                    'text',
                    `image:image/png:${createHash('sha256').update(bytes).digest('hex')}`,
                ]);
                return;
            }
            expect(events).toContainEqual(
                expect.objectContaining({
                    type: 'error',
                    message: expect.stringContaining('cannot receive browser comment images'),
                })
            );
            expect(textOf(events)).not.toContain('ok');
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });
    test('reports a question creation failure to the agent as an error', async () => {
        const { session } = use().start('question', {
            tools: [
                tool('ask_user', async () => {
                    throw new Error('Question service unavailable');
                }),
            ],
        });
        const events = await collect(session);
        await session.close();
        expect(textOf(events)).toContain('question error:');
        expect(textOf(events)).toContain('Question service unavailable');
    });
    test('streams the message and ends with done carrying its text', async () => {
        const { session } = use().start('say hello world');
        const events = await collect(session);

        await session.close();

        expect(types(events)).toEqual(['process', 'session', 'text', 'text', 'text', 'done']);
        expect(events[1]).toMatchObject({ type: 'session', sessionId: 'fake-1' });
        expect(textOf(events)).toBe('hello world');
        // Over v2 the message that ends the turn says the agent's id of it, which is where the session can be cut; v1 agents name none.
        expect(events.at(-2)).toEqual({
            type: 'text',
            delta: '',
            done: true,
            ...(protocol === 'v2' && { messageId: expect.any(String) }),
        });
        expect(events.at(-1)).toEqual({ type: 'done', result: 'hello world' });
        expect(events[0]).toMatchObject({ type: 'process', pid: expect.any(Number), pgid: expect.any(Number) });
    });

    test('a tool call runs, then finishes with its output, under the name of its kind', async () => {
        const { session } = use().start('tool search {"pattern":"x"}\nsay done');
        const events = await collect(session);
        const tools = events.filter(event => event.type === 'tool');

        await session.close();

        expect(tools).toEqual([
            { type: 'tool', toolCallId: 't1-1', name: 'Read', input: { pattern: 'x' }, state: 'running' },
            {
                type: 'tool',
                toolCallId: 't1-1',
                name: 'Read',
                input: { pattern: 'x' },
                state: 'done',
                output: 'search finished',
            },
        ]);
        // The message before a tool call and the one after it are two messages.
        expect(events.at(-1)).toEqual({ type: 'done', result: 'done' });
    });

    test('on Full access every request is allowed with the one-time option', async () => {
        const allow = use().start('perm');
        const allowed = await collect(allow.session);

        await allow.session.close();

        expect(textOf(allowed)).toBe('permission: once');
    });

    describe('on a preset that asks', () => {
        const ask = { preset: 'ask', answer: 'ask' } as const;

        test('the request is put to the run, classified, and the agent gets the option of the decision', async () => {
            const seen: ApprovalRequest[] = [];
            const decide = async (decision: ApprovalDecision) => {
                const { session } = use({ permission: ask }).start(
                    'perm execute {"title":"Run ls","rawInput":{"command":"ls -la","cwd":"/work"}}',
                    {
                        approve: async request => {
                            seen.push(request);

                            return decision;
                        },
                    }
                );
                const events = await collect(session);

                await session.close();
                current?.stop();

                return textOf(events);
            };

            expect(await decide('allow_once')).toBe('permission: once');
            // Allow for session is Clowdy's grant: the agent gets its one-time allow, never its own lasting option.
            expect(await decide('allow_always')).toBe('permission: once');
            expect(await decide('reject')).toBe('permission: reject');
            expect(seen[0]).toMatchObject({
                toolCallId: expect.any(String),
                title: 'Run ls',
                subject: { kind: 'command', command: 'ls -la', cwd: '/work' },
                decisions: ['allow_once', 'allow_always', 'reject'],
                key: 'command:ls -la',
            });
        });

        test('a request that was withdrawn is answered cancelled', async () => {
            const { session } = use({ permission: ask }).start('perm', { approve: async () => undefined });
            const events = await collect(session);

            await session.close();

            expect(textOf(events)).toBe('permission: cancelled');
        });

        test('with no one to ask, the request is refused', async () => {
            const { session } = use({ permission: ask }).start('perm');
            const events = await collect(session);

            await session.close();

            expect(textOf(events)).toBe('permission: reject');
        });

        test('auto-allows single clowdy commands when the CLI shim is active without prompting, even with no approver', async () => {
            const shim = { dir: '/tmp/clowdy-shim', command: '/tmp/clowdy-shim/clowdy' };
            const cliTool = { ...tool('task_list', async () => 'ok'), cli: { positional: [] } };
            const approve = mock(async () => 'reject' as const);

            const safeCmd = use({ permission: ask, shim }).start(
                'perm execute {"title":"Run clowdy","rawInput":{"command":"clowdy git pr-attribution"}}',
                { tools: [cliTool], approve }
            );
            expect(textOf(await collect(safeCmd.session))).toBe('permission: once');
            await safeCmd.session.close();
            current?.stop();
            expect(approve).not.toHaveBeenCalled();

            // Works in Safe mode too where no approver callback is provided.
            const safeNoApprove = use({ permission: ask, shim }).start(
                'perm execute {"title":"Run clowdy","rawInput":{"command":"\\"$CLOWDY_CLI\\" task list"}}',
                { tools: [cliTool] }
            );
            expect(textOf(await collect(safeNoApprove.session))).toBe('permission: once');
            await safeNoApprove.session.close();
            current?.stop();

            // Chained commands, local ./clowdy scripts, and sessions without the shim still ask the approver.
            const chained = use({ permission: ask, shim }).start(
                'perm execute {"title":"Run chained","rawInput":{"command":"clowdy git pr-attribution && rm -rf /"}}',
                { tools: [cliTool], approve }
            );
            expect(textOf(await collect(chained.session))).toBe('permission: reject');
            await chained.session.close();
            current?.stop();

            const repoScript = use({ permission: ask, shim }).start(
                'perm execute {"title":"Run local","rawInput":{"command":"./clowdy dev"}}',
                { tools: [cliTool], approve }
            );
            expect(textOf(await collect(repoScript.session))).toBe('permission: reject');
            await repoScript.session.close();
            current?.stop();

            const noShim = use({ permission: ask }).start(
                'perm execute {"title":"Run clowdy","rawInput":{"command":"clowdy git pr-attribution"}}',
                { tools: [cliTool], approve }
            );
            expect(textOf(await collect(noShim.session))).toBe('permission: reject');
            await noShim.session.close();
            expect(approve).toHaveBeenCalledTimes(3);
        });

        test('two requests at once are both put to the run, and each gets its own answer', async () => {
            const seen: ApprovalRequest[] = [];
            let release: () => void = () => undefined;
            const both = new Promise<void>(resolve => {
                release = resolve;
            });
            const approve: Approver = async request => {
                seen.push(request);

                if (seen.length === 2) {
                    release();
                }

                // Neither is answered before both were asked: they really are open together.
                await both;

                return request.subject.kind === 'command' && request.subject.command === 'first'
                    ? 'allow_once'
                    : 'reject';
            };
            const { session } = use({ permission: ask }).start('perm2', { approve });
            const events = await collect(session);

            await session.close();

            expect(textOf(events)).toBe('permissions: once,reject');
            expect(seen.map(request => request.subject)).toEqual([
                { kind: 'command', command: 'first' },
                { kind: 'command', command: 'second', ...(protocol === 'v2' && { cwd: '/work' }) },
            ]);
        });

        test('a request the agent takes back is answered cancelled, and the asker is told through its signal', async () => {
            let ended = false;
            const approve: Approver = (_request, signal) =>
                new Promise(resolve => {
                    signal.addEventListener(
                        'abort',
                        () => {
                            ended = true;
                            resolve(undefined);
                        },
                        { once: true }
                    );
                });
            const { session } = use({ permission: ask }).start('permcancel', { approve });
            const events = await collect(session);

            await session.close();

            expect(ended).toBe(true);
            expect(textOf(events)).toBe('permission: cancelled');
        });

        test('a Stop answers the waiting request cancelled and the asker is told through its signal, so nothing is left hanging', async () => {
            let asked: () => void = () => undefined;
            const waiting = new Promise<void>(resolve => {
                asked = resolve;
            });
            let ended = false;
            const approve: Approver = (_request, signal) =>
                new Promise(resolve => {
                    asked();
                    signal.addEventListener(
                        'abort',
                        () => {
                            ended = true;
                            resolve(undefined);
                        },
                        { once: true }
                    );
                });
            const { session, abort } = use({ permission: ask }).start('perm\nsay after', { approve });
            const reading = collect(session);

            await waiting;
            abort.abort();
            await reading;
            await session.close();

            expect(ended).toBe(true);
        });

        test('an `allow` answer needs no one to ask', async () => {
            const { session } = use({ permission: { preset: 'full', answer: 'allow' } }).start('perm', {
                approve: async () => 'reject',
            });
            const events = await collect(session);

            await session.close();

            expect(textOf(events)).toBe('permission: once');
        });
    });

    test('usage reports the confirmed model, prompt tokens and cost of the turn', async () => {
        const { session, abort } = use().start('usage 100 20 0.25\nusage 10 5 0.5', { model: 'Smart' });
        const events = await collect(session);

        await session.close();
        abort.abort();

        // The prompt's tokens add up, and its cost is the session's total so far.
        expect(events.filter(event => event.type === 'usage')).toEqual([
            { type: 'usage', model: 'smart', inputTokens: 110, outputTokens: 25, costUsd: 0.75 },
        ]);
    });

    test("the window's fill the agent reports becomes a context event", async () => {
        const { session } = use().start('context 21269 1000000\ncontext 22062 1000000\nsay ok');
        const events = await collect(session);

        await session.close();

        expect(events.filter(event => event.type === 'context')).toEqual([
            { type: 'context', used: 21269, size: 1_000_000 },
            { type: 'context', used: 22062, size: 1_000_000 },
        ]);
    });

    test('uses the saved Claude auto-compact window after the model reports its full capacity', async () => {
        const folder = mkdtempSync(join(tmpdir(), 'clowdy-claude-context-'));
        try {
            writeFileSync(
                join(folder, 'settings.json'),
                JSON.stringify({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 500_000 } } })
            );
            const runtime = use({ agentEnv: { CLAUDE_CONFIG_DIR: folder } });
            const resolve = runtime.registry.resolve.bind(runtime.registry);
            runtime.registry.resolve = async id => {
                const found = await resolve(id);
                return found.ok ? { ok: true, agent: { ...found.agent, id: 'claude' } } : found;
            };
            const { session } = runtime.start(
                'context 300000 500000 claude-opus-5-5\ncontext 300100 1000000\ncontext 310000 1000000 claude-sonnet-5\nsay ok',
                { cwd: folder }
            );
            const events = await collect(session);
            await session.close();

            expect(events.filter(event => event.type === 'context')).toEqual([
                { type: 'context', used: 300_000, size: 500_000 },
                { type: 'context', used: 300_100, size: 500_000 },
                { type: 'context', used: 310_000, size: 1_000_000 },
            ]);
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });

    test('the context limit the person chose is the window, and a smaller window of the model stays', async () => {
        const runtime = use();
        const resolve = runtime.registry.resolve.bind(runtime.registry);
        runtime.registry.resolve = async id => {
            const found = await resolve(id);
            return found.ok ? { ok: true, agent: { ...found.agent, contextLimit: 450_000 } } : found;
        };
        const { session } = runtime.start('context 21269 1048576\ncontext 22062 200000\nsay ok');
        const events = await collect(session);

        await session.close();

        expect(events.filter(event => event.type === 'context')).toEqual([
            { type: 'context', used: 21_269, size: 450_000 },
            { type: 'context', used: 22_062, size: 200_000 },
        ]);
    });

    test('a compact command reports its tool call and the smaller window, and a turn with no words still ends with done', async () => {
        const { session } = use().start('/compact');
        const events = await collect(session);

        await session.close();

        expect(
            events
                .filter(event => event.type === 'tool')
                .map(event => event.type === 'tool' && [event.name, event.state])
        ).toEqual([
            ['compact', 'running'],
            ['compact', 'done'],
        ]);
        // The counts reach the stream as the call's output, for the line that says what the compaction saved.
        expect(events.findLast(event => event.type === 'tool')).toMatchObject({
            output: JSON.stringify({ trigger: 'manual', preTokens: 22_062, postTokens: 6111, durationMs: 4200 }),
        });
        expect(events.filter(event => event.type === 'context')).toEqual([
            { type: 'context', used: 6111, size: 1_000_000 },
        ]);
        expect(events.at(-1)).toEqual({ type: 'done', result: undefined });
    });

    test.skipIf(protocol === 'v2')(
        "OpenCode's report of a compaction is a `compact` call, and one the person asked for that failed ends the turn with an error, not done",
        async () => {
            const { session } = use().start(
                'compaction started manual m1\ncompaction failed manual m1 compaction.failed Compaction summary did not match the required template'
            );
            const events = await collect(session);

            await session.close();

            expect(
                events
                    .filter(event => event.type === 'tool')
                    .map(event => event.type === 'tool' && [event.name, event.state])
            ).toEqual([
                ['compact', 'running'],
                ['compact', 'error'],
            ]);
            expect(events.at(-1)).toMatchObject({
                type: 'error',
                message: expect.stringContaining('OpenCode could not compact the conversation'),
            });
            expect(events.some(event => event.type === 'done')).toBe(false);
        }
    );

    test.skipIf(protocol === 'v2')('a compaction that completed ends the turn with done', async () => {
        const { session } = use().start(
            'compaction started manual m1\ncompaction completed manual m1\ncontext 3000 8192'
        );
        const events = await collect(session);

        await session.close();

        expect(events.findLast(event => event.type === 'tool')).toMatchObject({ name: 'compact', state: 'done' });
        expect(events.filter(event => event.type === 'context')).toEqual([{ type: 'context', used: 3000, size: 8192 }]);
        expect(events.at(-1)).toMatchObject({ type: 'done' });
    });

    test.skipIf(protocol === 'v2')(
        'synthesizes a `compact` call when an agent runs its compact command without reporting one',
        async () => {
            const runtime = use();
            const resolve = runtime.registry.resolve.bind(runtime.registry);
            runtime.registry.resolve = async id => {
                const found = await resolve(id);
                return found.ok ? { ...found, agent: { ...found.agent, compact: 'context 14000 1048576' } } : found;
            };
            const { session } = runtime.start('context 14000 1048576');
            const events = await collect(session);

            await session.close();

            expect(events.filter(event => event.type === 'tool')).toEqual([
                {
                    type: 'tool',
                    toolCallId: expect.stringMatching(/^compact-/),
                    name: 'compact',
                    input: {},
                    state: 'done',
                },
            ]);
            expect(events.at(-1)).toEqual({ type: 'done', result: undefined });
        }
    );

    test.skipIf(protocol === 'v2')(
        'synthesizes a `compact` call when context shrinks sharply mid-turn without an explicit compact event',
        async () => {
            const { session } = use().start('context 120000 1048576\ncontext 24000 1048576');
            const events = await collect(session);

            await session.close();

            expect(events.filter(event => event.type === 'tool')).toEqual([
                {
                    type: 'tool',
                    toolCallId: expect.stringMatching(/^compact-auto-/),
                    name: 'compact',
                    input: {},
                    state: 'done',
                    output: JSON.stringify({ preTokens: 120_000, postTokens: 24_000 }),
                },
            ]);
        }
    );

    test('a rate limit signal in the Claude adapter format becomes a limit event', async () => {
        const { session } = use().start('limit rejected 1900000000\nlimit allowed 1');
        const events = await collect(session);

        await session.close();

        expect(events.filter(event => event.type === 'limit')).toEqual([
            { type: 'limit', status: 'rejected', kind: 'five_hour', utilization: 0.95, resetsAt: 1_900_000_000 },
        ]);
    });

    test('the model, the folder and the system prompt reach the session', async () => {
        const { session } = use().start('info', { model: 'Smart', cwd: '/tmp', systemPrompt: 'be brief' });
        const events = await collect(session);

        await session.close();

        expect(JSON.parse(textOf(events))).toEqual({
            cwd: '/tmp',
            servers: [],
            systemPrompt: 'be brief',
            model: 'smart',
            prompts: 1,
        });
    });

    describe('the reasoning level', () => {
        const choice = async (options: Parameters<Rig['start']>[1], agentEnv = { FAKE_ACP_EFFORT: '1' }) => {
            const { session } = use({ agentEnv }).start('choice', options);
            const events = await collect(session);

            await session.close();

            return JSON.parse(textOf(events)) as { model: string; effort: string; sets: number };
        };

        test('is set after the model, on the level the new model offers', async () => {
            // `max` exists on `smart` only: set before the model it would be refused, so the order is the point.
            expect(await choice({ model: 'smart', effort: 'max' })).toEqual({ model: 'smart', effort: 'max', sets: 2 });
        });

        test('is found by its value in any case, or by the name the agent shows for it', async () => {
            expect(await choice({ model: 'smart', effort: 'MEDIUM' })).toEqual({
                model: 'smart',
                effort: 'medium',
                sets: 2,
            });
            expect(await choice({ model: 'smart', effort: 'extra high' })).toEqual({
                model: 'smart',
                effort: 'xhigh',
                sets: 2,
            });
        });

        test('is looked for in every reasoning option, so an option of another kind in front of it does not hide it', async () => {
            expect(await choice({ model: 'smart', effort: 'max' }, { FAKE_ACP_EFFORT: 'thinking' })).toEqual({
                model: 'smart',
                effort: 'max',
                sets: 2,
            });
        });

        test('is left to the agent, with a note in the log, when the model has no such level', async () => {
            const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

            try {
                expect(await choice({ model: 'fast', effort: 'max' })).toEqual({
                    model: 'fast',
                    effort: 'high',
                    sets: 0,
                });
                expect(warn).toHaveBeenCalledWith(
                    expect.stringContaining('offers no reasoning level called "max" for fast')
                );
            } finally {
                warn.mockRestore();
            }
        });

        test('is not sent again when the agent is on it already, and neither is the model', async () => {
            expect(await choice({ model: 'fast', effort: 'high' })).toEqual({ model: 'fast', effort: 'high', sets: 0 });
        });

        test('can be set without a model', async () => {
            expect(await choice({ effort: 'low' })).toEqual({ model: 'fast', effort: 'low', sets: 1 });
        });

        test('is set again on a session that resumes, since each turn is a new agent process', async () => {
            expect(await choice({ model: 'smart', effort: 'max', resumeSessionId: 'earlier-7' })).toEqual({
                model: 'smart',
                effort: 'max',
                sets: 2,
            });
        });
    });

    test.skipIf(protocol !== 'v2')(
        'boolean speed toggles in ACP v2 are set natively on new and resumed sessions',
        async () => {
            const { session } = use({ agentEnv: { FAKE_ACP_FAST: 'off', FAKE_ACP_EFFORT: '1' } }).start('choice', {
                model: 'smart',
                effort: 'max',
                fast: true,
            });
            const enabled = await collect(session);
            await session.close();
            expect(JSON.parse(textOf(enabled))).toEqual({ model: 'smart', effort: 'max', sets: 3, fastMode: true });

            const resumed = use({ agentEnv: { FAKE_ACP_FAST: 'on' } }).start('choice', {
                resumeSessionId: 'earlier-7',
            }).session;
            const disabled = await collect(resumed);
            await resumed.close();
            expect(JSON.parse(textOf(disabled))).toEqual({ model: 'fast', effort: 'high', sets: 1, fastMode: false });
        }
    );

    test('the warning of Codex about resuming a session recorded with another model is not shown as a message', async () => {
        const { session } = use({ agentEnv: { FAKE_ACP_RESUME_WARNING: '1' } }).start('say fresh', {
            resumeSessionId: 'earlier-7',
        });
        const events = await collect(session);

        await session.close();

        expect(textOf(events)).toBe('fresh');
    });

    test('what the agent needs to hear about the client reaches it as the _meta of the capabilities', async () => {
        const meta = { parameterizedModelPicker: true };
        const heard = async (options?: Parameters<typeof use>[0]) => {
            const { session } = use(options).start('capabilities');
            const events = await collect(session);

            await session.close();

            return JSON.parse(textOf(events));
        };

        // Version 1 says it offers no terminal; version 2 has none to offer and is silent on it, as on files.
        const told = await heard({ clientMeta: meta });

        expect(told).toMatchObject(protocol === 'v1' ? { terminal: false, _meta: meta } : { _meta: meta });

        if (protocol === 'v2') {
            expect(told).not.toHaveProperty('terminal');
            expect(told).not.toHaveProperty('fs');
        }

        // An agent that asks for nothing gets none.
        expect(await heard()).not.toHaveProperty('_meta');
    });

    test('the options an adapter reads reach new and resumed sessions', async () => {
        const meta = {
            claudeCode: {
                options: {
                    extraArgs: { 'no-chrome': null },
                    disallowedTools: ['AskUserQuestion', 'ExitPlanMode', 'Workflow'],
                },
            },
        };
        const rigged = use({ sessionMeta: meta });
        const heard = async (options: Parameters<Rig['start']>[1]) => {
            const { session } = rigged.start('info', options);
            const events = await collect(session);

            await session.close();
            return { info: JSON.parse(textOf(events)), opened: events.find(event => event.type === 'session') };
        };

        expect(await heard({})).toMatchObject({ info: { meta } });
        expect(await heard({ resumeSessionId: 'earlier-7' })).toMatchObject({
            info: { meta },
            opened: { type: 'session', sessionId: 'earlier-7' },
        });
    });

    test("a run's denial of the agent's own tools is added to the options of new and resumed sessions, and an agent that cannot apply it is not started", async () => {
        const meta = { claudeCode: { options: { disallowedTools: ['AskUserQuestion', 'Agent'], extraArgs: {} } } };
        const rigged = use({ sessionMeta: meta });
        const resolve = rigged.registry.resolve.bind(rigged.registry);
        let able = true;
        rigged.registry.resolve = async id => {
            const found = await resolve(id);
            return found.ok && able
                ? { ok: true, agent: { ...found.agent, denyNativeTools: claude.spec.denyNativeTools } }
                : found;
        };
        const { id } = ((await resolve(rigged.engine.id)) as { ok: true; agent: { id: string } }).agent;
        const heard = async (options: Parameters<Rig['start']>[1]) => {
            const { session } = rigged.start('info', options);
            const events = await collect(session);

            await session.close();
            return {
                events,
                info: events.some(event => event.type === 'text') ? JSON.parse(textOf(events)) : undefined,
            };
        };
        const nativeToolDeny = { agent: id, tools: ['Agent', 'Bash', 'WebFetch'] };
        const denied = {
            claudeCode: {
                options: { disallowedTools: ['AskUserQuestion', 'Agent', 'Bash', 'WebFetch'], extraArgs: {} },
            },
        };

        expect((await heard({ nativeToolDeny })).info).toMatchObject({ meta: denied });
        expect((await heard({ nativeToolDeny, resumeSessionId: 'earlier-7' })).info).toMatchObject({ meta: denied });
        // The agent's own options are not changed for a session without a denial.
        expect((await heard({})).info).toMatchObject({ meta });

        // The tools of another agent, or an agent with no way to remove them: the session is refused before it opens.
        const refusals: [NativeToolDeny, boolean][] = [
            [{ agent: 'codex', tools: ['Bash'] }, true],
            [nativeToolDeny, false],
        ];
        for (const [deny, canApply] of refusals) {
            able = canApply;
            const { events, info } = await heard({ nativeToolDeny: deny });
            expect(info).toBeUndefined();
            expect(events).toContainEqual(
                expect.objectContaining({
                    type: 'error',
                    message: expect.stringContaining('cannot apply the restriction of its own tools'),
                })
            );
            expect(types(events)).not.toContain('session');
        }
    });

    test('an agent without the system prompt capability gets it in front of the first message', async () => {
        const { session } = use({ agentEnv: { FAKE_ACP_SYSTEM_PROMPT: '0' } }).start('prompt', {
            systemPrompt: 'be brief',
        });
        const events = await collect(session);

        await session.close();

        expect(JSON.parse(textOf(events).replace(/^(ok)+/, ''))).toBe(
            '<clowdy-system-instruction>\nbe brief\n</clowdy-system-instruction>\n\nprompt'
        );
    });

    // ACP v1 only (`AgentSpec.systemPromptMeta`).
    test.skipIf(protocol === 'v2')(
        'an agent that takes the system prompt in the _meta of its session gets it there on a new session and on a resume, and not in front of the message',
        async () => {
            const rigged = use({
                agentEnv: { FAKE_ACP_SYSTEM_PROMPT: '0' },
                sessionMeta: { initial: true },
                systemPromptMeta: text => ({ antigravity: { systemPrompt: { append: text } } }),
            });
            const heard = async (options: Parameters<Rig['start']>[1]) => {
                const { session } = rigged.start('info', { systemPrompt: 'be brief', ...options });
                const events = await collect(session);

                await session.close();

                return JSON.parse(textOf(events)) as { meta: unknown; systemPrompt?: string };
            };
            const meta = { initial: true, antigravity: { systemPrompt: { append: 'be brief' } } };

            // `info` is the message itself: it was not put behind the system prompt, or the fake agent would have taken it for text.
            expect(await heard({})).toMatchObject({ meta });
            expect(await heard({ resumeSessionId: 'earlier-7' })).toMatchObject({ meta });
            expect((await heard({})).systemPrompt).toBeUndefined();
        }
    );

    describe('a system prompt through the environment of the agent (`AgentSpec.systemPromptEnv`)', () => {
        let dataDir: string;

        beforeEach(() => {
            dataDir = mkdtempSync(join(tmpdir(), 'clowdy-prompt-env-'));
        });
        afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

        const heard = async (rigged: Rig, options: Parameters<Rig['start']>[1] = {}) => {
            const { session } = rigged.start('info', { systemPrompt: 'be brief', ...options });
            const events = await collect(session);

            await session.close();

            return JSON.parse(textOf(events)) as { systemPrompt?: string; promptFile?: string };
        };

        test('is a file the agent is told of at every launch, a resume in a new process included, and is not put in front of the message', async () => {
            const rigged = use({
                agentEnv: { FAKE_ACP_SYSTEM_PROMPT: '0' },
                dataDir,
                systemPromptEnv: file => ({ FAKE_ACP_PROMPT_FILE: file }),
            });

            // `info` is the message itself: it was not put behind the system prompt, or the fake agent would have taken it for text.
            const first = await heard(rigged);
            const resumed = await heard(rigged, { resumeSessionId: 'earlier-7' });

            expect(first.systemPrompt).toBeUndefined();
            expect(first.promptFile).toStartWith(join(dataDir, 'system-prompts'));
            expect(readFileSync(first.promptFile!, 'utf8')).toBe('be brief');
            expect(resumed.promptFile).toBe(first.promptFile);

            if (process.platform !== 'win32') expect(statSync(first.promptFile!).mode & 0o777).toBe(0o600);
        });

        const sentFirst = async (rigged: Rig) => {
            const { session } = rigged.start('prompt', { systemPrompt: 'be brief' });
            const events = await collect(session);

            await session.close();

            return JSON.parse(textOf(events).replace(/^(ok)+/, ''));
        };
        const inFront = '<clowdy-system-instruction>\nbe brief\n</clowdy-system-instruction>\n\nprompt';

        test('goes in front of the first message when the environment cannot carry it', async () => {
            const rigged = use({
                agentEnv: { FAKE_ACP_SYSTEM_PROMPT: '0' },
                dataDir,
                systemPromptEnv: () => undefined,
            });

            expect(await sentFirst(rigged)).toBe(inFront);
        });

        test('goes in front of the first message when there is no data directory to write it in', async () => {
            const rigged = use({
                agentEnv: { FAKE_ACP_SYSTEM_PROMPT: '0' },
                systemPromptEnv: file => ({ FAKE_ACP_PROMPT_FILE: file }),
            });

            expect(await sentFirst(rigged)).toBe(inFront);
        });
    });

    test("the agent gets the daemon's environment without its secrets or the provider keys of the agent", async () => {
        const env = {
            HOME: '/home/someone',
            CLOWDY_TOKEN: 'secret',
            ELECTRON_RUN_AS_NODE: '1',
            PATH: process.env.PATH,
        };
        const { session } = use({ env }).start('env HOME\nenv CLOWDY_TOKEN\nenv ELECTRON_RUN_AS_NODE');
        const events = await collect(session);

        await session.close();

        expect(textOf(events)).toBe('HOME=/home/someoneCLOWDY_TOKEN=ELECTRON_RUN_AS_NODE=');
        // Bun starts the fake agent with a home folder that does not exist, which can take a while on a busy machine.
    }, 20_000);
});

eachProtocol('steering', protocol => {
    /** Reads the session to its end, steering `text` once the agent has said `after`; returns the events and what the steer resolved to. */
    async function steerDuring(prompt: string, after: string, text: string, options?: Parameters<typeof rig>[0]) {
        const { session } = use(options).start(prompt);
        const events: EngineEvent[] = [];
        let answer: Promise<boolean> | undefined;

        for await (const event of session) {
            events.push(event);

            if (!answer && textOf(events).includes(after)) {
                answer = session.steer!(text);
            }

            if (event.type === 'done' || event.type === 'error') {
                break;
            }
        }

        const taken = await answer;

        await session.close();

        return { events, taken };
    }

    test('a steer of the running prompt is injected, and the agent answers it in the same turn', async () => {
        const { events, taken } = await steerDuring('say first\nsleep 200\nsay last', 'first', 'say steered', {
            agentEnv: { FAKE_ACP_STEERING: '1' },
        });

        expect(taken).toBe(true);
        expect(types(events).filter(type => type === 'done')).toHaveLength(1);
        expect(textOf(events)).toBe('firststeeredlast');
    });

    test.skipIf(protocol === 'v2')(
        'an agent that does not say it can steer is not asked, and the message stays with the runtime',
        async () => {
            const log = join(mkdtempSync(join(tmpdir(), 'clowdy-steer-')), 'requests');
            const { events, taken } = await steerDuring('say first\nsleep 100\nsay last', 'first', 'say steered', {
                agentEnv: { FAKE_ACP_LOG: log },
            });

            expect(taken).toBe(false);
            expect(textOf(events)).toBe('firstlast');
            expect(readFileSync(log, { encoding: 'utf8', flag: 'a+' })).toBe('');
            rmSync(dirname(log), { recursive: true, force: true });
        }
    );

    /** What the session says of steering before it has started and once the agent has answered the handshake (its `session` event). */
    async function canSteerAround(options?: Parameters<typeof rig>[0]) {
        const { session } = use(options).start('say hello');
        const before = session.canSteer;

        for await (const event of session) {
            if (event.type === 'session') {
                break;
            }
        }

        const after = session.canSteer;

        await session.close();

        return { before, after };
    }

    test('an agent that says in its handshake that it can steer says so, and is taken to until it has spoken', async () => {
        expect(await canSteerAround({ agentEnv: { FAKE_ACP_STEERING: '1' } })).toEqual({ before: true, after: true });
    });

    test.skipIf(protocol === 'v2')(
        'a v1 agent with promptSteer stays steerable and injects consecutive steers via concurrent session/prompt without ending the turn early',
        async () => {
            const log = join(mkdtempSync(join(tmpdir(), 'clowdy-prompt-steer-')), 'requests');
            const runtime = use({ agentEnv: { FAKE_ACP_PROMPT_STEER: '1', FAKE_ACP_LOG: log } });
            const resolve = runtime.registry.resolve.bind(runtime.registry);
            runtime.registry.resolve = async id => {
                const found = await resolve(id);
                return found.ok ? { ok: true, agent: { ...found.agent, promptSteer: true } } : found;
            };
            const { session } = runtime.start('say first\nsleep 200\nsay last');
            const events: EngineEvent[] = [];
            let steer1: Promise<boolean> | undefined;
            let steer2: Promise<boolean> | undefined;
            let canSteerAfterSession: boolean | undefined;

            for await (const event of session) {
                events.push(event);
                if (event.type === 'session') canSteerAfterSession = session.canSteer;
                if (!steer1 && textOf(events).includes('first')) {
                    steer1 = session.steer!('say one');
                    await steer1;
                    steer2 = session.steer!('say two');
                }
                if (event.type === 'done' || event.type === 'error') break;
            }

            await session.close();

            expect(canSteerAfterSession).toBe(true);
            expect(await steer1).toBe(true);
            expect(await steer2).toBe(true);
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
            expect(textOf(events)).toBe('firstonetwolast');
            expect(readFileSync(log, 'utf8')).toBe('prompt-steer say one\nprompt-steer say two\n');
            rmSync(dirname(log), { recursive: true, force: true });
        }
    );

    test.skipIf(protocol === 'v2')(
        'a promptSteer steer that finishes the turn before the replaced prompt resolves still reports accepted',
        async () => {
            const runtime = use({ agentEnv: { FAKE_ACP_PROMPT_STEER: 'late-handover' } });
            const resolve = runtime.registry.resolve.bind(runtime.registry);
            runtime.registry.resolve = async id => {
                const found = await resolve(id);
                return found.ok ? { ok: true, agent: { ...found.agent, promptSteer: true } } : found;
            };
            const { session } = runtime.start('say first\nsleep 10');
            const events: EngineEvent[] = [];
            let steer: Promise<boolean> | undefined;

            for await (const event of session) {
                events.push(event);
                if (!steer && textOf(events).includes('first')) {
                    steer = session.steer!('say steered');
                }
                if (event.type === 'done' || event.type === 'error') break;
            }

            await session.close();

            expect(await steer).toBe(true);
            expect(textOf(events)).toBe('firststeered');
        }
    );

    test.skipIf(protocol === 'v2')(
        'an agent that does not say it can steer cannot, once its handshake is answered',
        async () => {
            expect(await canSteerAround()).toEqual({ before: true, after: false });
        }
    );

    test.skipIf(protocol === 'v1')(
        'an agent over v2 can always steer: a prompt into a running turn is inserted',
        async () => {
            expect(await canSteerAround()).toEqual({ before: true, after: true });
        }
    );

    test.skipIf(protocol === 'v1')(
        'a steer is a prompt the agent inserts into the turn: no steering method is asked, and one answer ends the whole turn',
        async () => {
            const log = join(mkdtempSync(join(tmpdir(), 'clowdy-steer-')), 'requests');
            const { events, taken } = await steerDuring('say first\nsleep 200\nsay last', 'first', 'say steered', {
                agentEnv: { FAKE_ACP_LOG: log },
            });

            expect(taken).toBe(true);
            // The agent logs a prompt that came while its turn ran, which is how a v2 steer arrives.
            expect(readFileSync(log, 'utf8')).toBe('steer say steered\n');
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
            expect(textOf(events)).toBe('firststeeredlast');
            rmSync(dirname(log), { recursive: true, force: true });
        }
    );

    test.skipIf(protocol === 'v1')(
        'a prompt the agent holds until the turn is over is no steer that landed, even when its answer comes before the reader looks again',
        async () => {
            const log = join(mkdtempSync(join(tmpdir(), 'clowdy-steer-')), 'requests');
            const { session } = use({ agentEnv: { FAKE_ACP_QUEUE: '1', FAKE_ACP_LOG: log } }).start(
                'say first\nsleep 200\nsay last'
            );
            const events: EngineEvent[] = [];
            let steer: Promise<boolean> | undefined;

            for await (const event of session) {
                events.push(event);

                if (!steer && textOf(events).includes('first')) {
                    steer = session.steer!('say steered');
                }

                if (event.type === 'done') {
                    // Codex answers the held prompt right after the `idle` that ends the turn; the session is still open while the reader is busy.
                    await until(() => readFileSync(log, 'utf8').includes('queued'), 'the agent to hold the prompt');
                    await Bun.sleep(200);
                    break;
                }
            }

            await session.close();

            // The turn ended on its own `idle`: the held prompt belongs to a turn this layer never reads, so the runtime keeps the message.
            expect(await steer).toBe(false);
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
            expect(textOf(events)).toBe('firstlast');
            rmSync(dirname(log), { recursive: true, force: true });
        }
    );

    test('a steer that comes before the prompt waits for it, and one after the turn is refused', async () => {
        // The steer goes out right behind the prompt, and the agent may answer it before its turn has begun (the fake one does: its steering handler comes
        // first in its dispatch), so the session asks again 100 ms later. The turn outlasts that retry by far, or the turn could end before it.
        const { session } = use({ agentEnv: { FAKE_ACP_STEERING: '1' } }).start('say first\nsleep 1000');
        // Nothing runs until the session is read: the agent is not even started yet.
        const early = session.steer!('say early');
        const events = await collect(session);
        const late = await session.steer!('say late');

        await session.close();

        expect(await early).toBe(true);
        expect(late).toBe(false);
        expect(textOf(events)).toBe('firstearly');
    });

    test('a session that ends before its prompt refuses the steer that waited for it', async () => {
        const { session, abort } = use({ agentEnv: { FAKE_ACP_STEERING: '1' } }).start('say first');
        const waiting = session.steer!('say steered');

        abort.abort();
        await collect(session);
        await session.close();

        expect(await waiting).toBe(false);
    });
});

eachProtocol('resuming', protocol => {
    test('session/resume continues the earlier session id', async () => {
        const { session } = use().start('info', { resumeSessionId: 'earlier-7' });
        const events = await collect(session);

        await session.close();

        expect(events.find(event => event.type === 'session')).toEqual({ type: 'session', sessionId: 'earlier-7' });
        expect(JSON.parse(textOf(events))).toMatchObject({ prompts: 1 });
    });

    test.skipIf(protocol === 'v2')('session/load replays the conversation, which is swallowed', async () => {
        const { session } = use({ agentEnv: { FAKE_ACP_RESUME: 'load' } }).start('say fresh', {
            resumeSessionId: 'earlier-7',
        });
        const events = await collect(session);

        await session.close();

        expect(events.find(event => event.type === 'session')).toEqual({ type: 'session', sessionId: 'earlier-7' });
        expect(textOf(events)).toBe('fresh');
    });

    test.skipIf(protocol === 'v1')(
        'a resume asks for no replay of the history, and one the agent sends anyway, with a stale end of turn in it, is not news',
        async () => {
            const { session } = use({ agentEnv: { FAKE_ACP_REPLAY: 'always' } }).start('info\nsay fresh', {
                resumeSessionId: 'earlier-7',
            });
            const events = await collect(session);

            await session.close();

            expect(events.find(event => event.type === 'session')).toEqual({ type: 'session', sessionId: 'earlier-7' });
            // The turn did not end at the replayed `idle`: the agent's own words are all there, and nothing of the history.
            expect(JSON.parse(textOf(events).replace(/fresh$/, ''))).not.toHaveProperty('replayFrom');
            expect(textOf(events)).toMatch(/fresh$/);
            expect(textOf(events)).not.toContain('replayed');
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
        }
    );

    test.skipIf(protocol === 'v1')(
        'an agent that replays only when asked is not asked, and the turn runs on the session it continues',
        async () => {
            const { session } = use({ agentEnv: { FAKE_ACP_RESUME_WARNING: '1' } }).start('info', {
                resumeSessionId: 'earlier-7',
            });
            const events = await collect(session);

            await session.close();

            expect(JSON.parse(textOf(events))).toMatchObject({ prompts: 1 });
            expect(JSON.parse(textOf(events))).not.toHaveProperty('replayFrom');
        }
    );

    test('an agent that cannot resume starts a new session, which the runtime stores instead', async () => {
        const { session } = use({ agentEnv: { FAKE_ACP_RESUME: 'none' } }).start('say fresh', {
            resumeSessionId: 'earlier-7',
        });
        const events = await collect(session);

        await session.close();

        expect(events.find(event => event.type === 'session')).toEqual({ type: 'session', sessionId: 'fake-1' });
    });
});

eachProtocol("the project's other folders", protocol => {
    const folders = ['/work/api', '/work/notes'];
    const advertised = { FAKE_ACP_DIRECTORIES: '1' };

    /** The session a turn ended up in and the folders it was opened with, as the fake agent's `info` directive reports them. */
    const opened = async (agentEnv: Record<string, string>, options: Parameters<Rig['start']>[1] = {}) => {
        const { session } = use({ agentEnv }).start('info', options);
        const events = await collect(session);

        await session.close();
        current?.stop();

        const said = events.find(event => event.type === 'session');

        return {
            sessionId: said?.type === 'session' ? said.sessionId : undefined,
            ...(JSON.parse(textOf(events)) as { directories?: string[]; prompts: number }),
        };
    };

    test('reach a new session of an agent that advertises them, in their order', async () => {
        expect(await opened(advertised, { additionalDirectories: folders })).toMatchObject({
            sessionId: 'fake-1',
            directories: folders,
        });
    });

    test('reach a session that resumes (or loads, on v1), and a list changed since the last turn continues the same session', async () => {
        const first = await opened(advertised, { additionalDirectories: ['/work/api'] });
        const resumed = await opened(advertised, { additionalDirectories: folders, resumeSessionId: first.sessionId });
        expect(first).toMatchObject({ sessionId: 'fake-1', directories: ['/work/api'] });
        expect(resumed).toMatchObject({ sessionId: 'fake-1', directories: folders });

        // Version 2 has no `session/load`.
        if (protocol === 'v1') {
            expect(
                await opened(
                    { ...advertised, FAKE_ACP_RESUME: 'load' },
                    { additionalDirectories: folders, resumeSessionId: 'earlier-7' }
                )
            ).toMatchObject({ sessionId: 'earlier-7', directories: folders });
        }
    });

    test('are left out for an agent that does not advertise them, new or resumed, and when there are none', async () => {
        expect(await opened({}, { additionalDirectories: folders })).not.toHaveProperty('directories');
        // Grok's resume refuses a list it did not ask for.
        const resumed = await opened({}, { additionalDirectories: folders, resumeSessionId: 'earlier-7' });

        expect(resumed.sessionId).toBe('earlier-7');
        expect(resumed).not.toHaveProperty('directories');
        expect(await opened(advertised, { additionalDirectories: [] })).not.toHaveProperty('directories');
        expect(await opened(advertised)).not.toHaveProperty('directories');
    });
});

eachProtocol('a session that cannot be continued', () => {
    const record = 'RECORD: the person asked for a footer.';
    /** What goes in front of the message for Clowdy's own text: each part in a tag of its own, then a blank line. */
    const system = (text: string) => `<clowdy-system-instruction>\n${text}\n</clowdy-system-instruction>\n\n`;
    const recorded = (text: string) => `<clowdy-conversation-record>\n${text}\n</clowdy-conversation-record>\n\n`;
    /** The fake agent answers every line it does not know with `ok` and the `prompt` directive with the whole prompt as a JSON string, last. */
    const promptIn = (events: EngineEvent[]): string => {
        const said = textOf(events);

        return JSON.parse(said.slice(said.indexOf('"'))) as string;
    };
    /** What the agent was asked in its first prompt of the new session, as the fake agent's `prompt` directive reports it. */
    const promptOf = async (
        agentEnv: Record<string, string>,
        options: Partial<Parameters<ReturnType<typeof use>['start']>[1]> & object = {}
    ) => {
        const { session } = use({ agentEnv }).start('prompt', { resumeSessionId: 'earlier-7', ...options });
        const events = await collect(session);

        await session.close();

        return { events, prompt: promptIn(events) };
    };

    test('starts a new session that is told what the conversation was, ahead of the message', async () => {
        const { events, prompt } = await promptOf({ FAKE_ACP_LOST: '1' }, { history: () => record });

        expect(events.find(event => event.type === 'session')).toEqual({ type: 'session', sessionId: 'fake-1' });
        expect(prompt).toBe(`${recorded(record)}prompt`);
    });

    test('an agent that cannot resume at all is told as well', async () => {
        const { prompt } = await promptOf({ FAKE_ACP_RESUME: 'none' }, { history: () => record });

        expect(prompt).toBe(`${recorded(record)}prompt`);
    });

    test('an agent that takes no system prompt gets it first, then the record, then the message', async () => {
        const { prompt } = await promptOf(
            { FAKE_ACP_LOST: '1', FAKE_ACP_SYSTEM_PROMPT: '0' },
            { history: () => record, systemPrompt: 'SYSTEM' }
        );

        expect(prompt).toBe(`${system('SYSTEM')}${recorded(record)}prompt`);
    });

    test('a session that resumes is not told, and the record is not even made', async () => {
        const history = mock(() => record);
        const { prompt } = await promptOf({}, { history });

        expect(prompt).toBe('prompt');
        expect(history).not.toHaveBeenCalled();
    });

    test('a resumed session without a system prompt channel gets updated thread instructions with the assignment', async () => {
        const { prompt } = await promptOf(
            { FAKE_ACP_SYSTEM_PROMPT: '0' },
            { systemPrompt: 'Report your findings to your parent', refreshSystemPrompt: true }
        );

        expect(prompt).toBe(`${system('Report your findings to your parent')}prompt`);
    });

    test('a reconstructed session receives the record without attempting resume', async () => {
        const { session } = use({ agentEnv: { FAKE_ACP_SYSTEM_PROMPT: '0' } }).start('prompt', {
            reconstruct: true,
            history: () => record,
            systemPrompt: 'ROOT',
        });
        const events = await collect(session);
        await session.close();
        expect(promptIn(events)).toBe(`${system('ROOT')}${recorded(record)}prompt`);
    });

    test('a first session, which has nothing to continue, is not told either', async () => {
        const history = mock(() => record);
        const { session } = use().start('prompt', { history });
        const events = await collect(session);

        await session.close();

        expect(promptIn(events)).toBe('prompt');
        expect(history).not.toHaveBeenCalled();
    });

    test('a record that cannot be made, or that is empty, leaves the message as it is', async () => {
        const failing = await promptOf(
            { FAKE_ACP_LOST: '1' },
            {
                history: () => {
                    throw new Error('the stream is gone');
                },
            }
        );
        const empty = await promptOf({ FAKE_ACP_LOST: '1' }, { history: () => undefined });

        expect(failing.prompt).toBe('prompt');
        expect(failing.events.at(-1)).toMatchObject({ type: 'done' });
        expect(empty.prompt).toBe('prompt');
    });
});

eachProtocol('failures', () => {
    const errorOf = async (prompt: string, options?: Parameters<typeof rig>[0]) => {
        const { session } = use(options).start(prompt);
        const events = await collect(session);

        await session.close();

        return events.find(event => event.type === 'error');
    };

    test('authentication required names the agent and its sign-in command', async () => {
        expect(await errorOf('say hi', { agentEnv: { FAKE_ACP_AUTH: '1' } })).toMatchObject({
            type: 'error',
            code: 'not_logged_in',
            message: expect.stringContaining('Fake ACP is not signed in'),
        });
    });

    test('an overloaded service is retryable', async () => {
        expect(await errorOf('fail -32603 API Error: 529 {"error":{"message":"Overloaded"}}')).toMatchObject({
            code: 'overloaded',
            retryable: true,
        });
    });

    test('a usage limit says when it resets and is retryable', async () => {
        expect(await errorOf('fail -32603 You have hit your limit. It resets 3pm')).toMatchObject({
            code: 'usage_limit',
            retryable: true,
            message: expect.stringContaining('resets 3pm'),
        });
    });

    test('an inline quota banner emitted as assistant text becomes a limit rejection instead of text', async () => {
        const before = Date.now();
        const { session } = use().start(
            'say ⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 68h28m47s.'
        );
        const events = await collect(session);

        await session.close();

        expect(events.filter(event => event.type === 'text')).toEqual([]);
        const limit = events.find(
            (event): event is Extract<(typeof events)[number], { type: 'limit' }> => event.type === 'limit'
        );
        expect(limit).toMatchObject({ type: 'limit', status: 'rejected' });
        expect(limit?.resetsAt).toBeGreaterThanOrEqual(before + (68 * 3600 + 28 * 60 + 47) * 1000);
    });

    test('a crash quotes the end of what the agent wrote to stderr', async () => {
        expect(await errorOf('say before\ncrash')).toMatchObject({
            code: 'process_crashed',
            retryable: true,
            message: expect.stringContaining('boom: the fake agent crashed'),
        });
    });

    test('an agent that is not installed fails with engine_missing before anything starts', async () => {
        const { session } = use({ command: '/nonexistent/agent', args: [] }).start('say hi');
        const events = await collect(session);

        expect(events).toEqual([
            {
                type: 'error',
                message: 'The command "/nonexistent/agent" of Fake ACP was not found',
                code: 'engine_missing',
            },
        ]);
    });

    test('a program that exists but is not an ACP agent ends as a crash, not a hang', async () => {
        const { session } = use({ command: process.execPath, args: ['-e', 'process.exit(2)'] }).start('say hi');
        const events = await collect(session);

        await session.close();

        expect(events.at(-1)).toMatchObject({ type: 'error', code: 'process_crashed' });
    });
});

eachProtocol('cancelling', () => {
    test('aborting stops the agent and its process group, and the session ends without an error', async () => {
        const { session, abort } = use().start('say working\nsleep 30000');
        const events: EngineEvent[] = [];
        let pid = 0;

        for await (const event of session) {
            events.push(event);

            if (event.type === 'process') {
                pid = event.pid;
            }

            if (event.type === 'text' && textOf(events) === 'working') {
                abort.abort();
            }
        }

        const started = Date.now();

        await session.close();

        expect(Date.now() - started).toBeLessThan(4000);
        expect(types(events)).not.toContain('done');
        expect(types(events)).not.toContain('error');
        expect(() => process.kill(pid, 0)).toThrow();
    });

    test('the agent is told with session/cancel before its input closes', async () => {
        const log = join(mkdtempSync(join(tmpdir(), 'clowdy-cancel-')), 'cancels');
        const { session, abort } = use({ agentEnv: { FAKE_ACP_LOG: log } }).start('say working\nsleep 30000');

        for await (const event of session) {
            if (event.type === 'text' && event.delta) {
                abort.abort();
            }
        }

        await session.close();

        expect(readFileSync(log, 'utf8')).toBe('cancel fake-1\n');
        rmSync(dirname(log), { recursive: true, force: true });
    });

    test('a program that never answers the handshake ends the turn with a message, and its process is stopped', async () => {
        // Not an ACP agent: it writes to stderr and says nothing on the wire.
        const { session } = use({
            command: '/bin/sh',
            args: ['-c', 'echo not an agent >&2; sleep 30'],
            initializeTimeoutMs: 400,
        }).start('say hi');
        const events = await collect(session);
        const failed = events.find(event => event.type === 'error');

        await session.close();

        expect(failed).toMatchObject({ type: 'error' });
        expect((failed as { message: string }).message).toMatch(/did not answer the ACP handshake.*not an agent/s);

        const launched = events.find(event => event.type === 'process');

        await until(() => launched === undefined || !alive(launched.pid), 'the process to be gone');
    });

    test('aborting while the agent is still starting ends the session and leaves no process', async () => {
        const { session, abort } = use().start('sleep 30000');
        const iterator = session[Symbol.asyncIterator]();
        const first = iterator.next();
        const events: EngineEvent[] = [];

        // Nothing has happened yet: the program is still being looked for.
        abort.abort();

        for (let event = await first; !event.done; event = await iterator.next()) {
            events.push(event.value);
        }

        const started = Date.now();

        await session.close();

        expect(Date.now() - started).toBeLessThan(4000);
        expect(types(events)).not.toContain('session');
        expect(types(events)).not.toContain('error');

        const launched = events.find(event => event.type === 'process');

        await until(() => launched === undefined || !alive(launched.pid), 'the agent to be gone');
    });

    test('a reader that stops right at the process event does not leave the process behind', async () => {
        const { session } = use().start('sleep 30000');
        let pid = 0;

        for await (const event of session) {
            if (event.type === 'process') {
                pid = event.pid;
                break;
            }
        }

        await session.close();
        await until(() => !alive(pid), 'the agent to be gone');
    });
});

eachProtocol("the runtime's tools", () => {
    test("an agent calls them through the bridge, the call runs in the daemon, and its calls show under the tool's own name", async () => {
        const seen: unknown[] = [];
        const tools = [
            tool('task_list', async input => {
                seen.push(input);

                return { tasks: ['CLW-1'] };
            }),
            tool('task_get', async () => {
                throw new Error('No task CLW-9');
            }),
        ];
        const { session } = use().start('info\ncall task_list {"project":"p"}\ncall task_get {}', { tools });
        const events = await collect(session);

        await session.close();

        expect(seen).toEqual([{ project: 'p' }]);
        expect(JSON.parse(textOf(events).split('}')[0] + '}')).toMatchObject({ servers: ['clowdy'] });
        expect(textOf(events)).toContain('result: {"tasks":["CLW-1"]}');
        expect(textOf(events)).toContain('error: No task CLW-9');
        expect(
            events
                .filter(event => event.type === 'tool')
                .map(event => event.type === 'tool' && [event.name, event.state])
        ).toEqual([
            ['task_list', 'running'],
            ['task_list', 'done'],
            ['task_get', 'running'],
            ['task_get', 'error'],
        ]);
    });

    test('cancelling the run aborts a tool call that is still running', async () => {
        let entered = false;
        let aborted = false;
        const tools = [
            tool(
                'ask_user',
                (_input, signal) =>
                    new Promise((_resolve, reject) => {
                        entered = true;
                        signal.addEventListener('abort', () => {
                            aborted = true;
                            reject(new Error('cancelled'));
                        });
                    })
            ),
        ];

        const { session, abort } = use().start('call ask_user {}', { tools });
        const reading = collect(session);

        await until(() => entered, 'the agent to call the tool');
        abort.abort();
        await reading;
        await session.close();

        expect(aborted).toBe(true);
    });
});

describe('probing an agent', () => {
    test('opens a session without a prompt and reports what the agent can do', async () => {
        const { registry, bridge } = use();
        const probe = await probeAgent(registry, bridge, 'fake-acp', { cwd: process.cwd() });

        expect(probe).toMatchObject({
            id: 'fake-acp',
            protocolVersion: 1,
            agentInfo: { name: 'fake-acp-agent', version: '1.0.0' },
            sessionId: 'fake-1',
            options: ['model (model)'],
            capabilities: { sessionCapabilities: { resume: {}, systemPrompt: {} } },
        });
    });

    test('tells the agent what a run tells it about the client, so the options it shows are the ones a run gets', async () => {
        const meta = { parameterizedModelPicker: true };
        const heard = async (options: Parameters<typeof use>[0]) => {
            current?.stop();

            const { registry, bridge } = use({ ...options, agentEnv: { FAKE_ACP_ECHO_CLIENT: '1' } });

            return (await probeAgent(registry, bridge, 'fake-acp', { cwd: process.cwd() })).capabilities._meta?.client;
        };

        expect(await heard({ clientMeta: meta })).toMatchObject({ terminal: false, _meta: meta });
        expect(await heard({})).not.toHaveProperty('_meta');
    });

    test('says why an agent that is not there, or is not an ACP agent, cannot be probed', async () => {
        const missing = use({ command: '/nonexistent/agent', args: [] });

        await expect(probeAgent(missing.registry, missing.bridge, 'fake-acp', { cwd: process.cwd() })).rejects.toThrow(
            'was not found'
        );

        const broken = use({
            command: process.execPath,
            args: ['-e', 'console.error("not an agent"); process.exit(2)'],
        });

        await expect(
            probeAgent(broken.registry, broken.bridge, 'fake-acp', { cwd: process.cwd(), timeoutMs: 5000 })
        ).rejects.toThrow('The agent wrote: not an agent');
    });
});

eachProtocol('the title an agent gives its session', () => {
    const named = { FAKE_ACP_TITLES: '1' };
    const logPath = () => join(mkdtempSync(join(tmpdir(), 'clowdy-titles-')), 'agent.log');

    /** What a runtime that wants the name does: takes the first title that is not the message again, and says so. */
    const wanting = (message = 'a message that is no title') => {
        const given: string[] = [];

        return { given, title: { onTitle: (title: string) => given.push(title) > 0 && title !== message } };
    };

    const pidOf = (events: EngineEvent[]) => {
        const process = events.find(event => event.type === 'process');

        return process?.type === 'process' ? process.pid : -1;
    };

    test('a title the runtime keeps is given to the agent before the first message, and the agent names nothing over it', async () => {
        const log = logPath();
        const { session } = use({ agentEnv: { ...named, FAKE_ACP_LOG: log } }).start('title Made by the agent\ninfo', {
            title: { keep: 'Fix the login form' },
        });
        const events = await collect(session);

        await session.close();

        expect(JSON.parse(textOf(events))).toMatchObject({ title: 'Fix the login form' });
        expect(readFileSync(log, 'utf8')).toBe('title fake-1 Fix the login form\n');
        rmSync(dirname(log), { recursive: true, force: true });
    });

    test('an agent that does not name sessions is not asked to keep one', async () => {
        const log = logPath();
        const { session } = use({ agentEnv: { FAKE_ACP_LOG: log } }).start('info', {
            title: { keep: 'Fix the login form' },
        });
        const events = await collect(session);

        await session.close();

        expect(JSON.parse(textOf(events))).not.toHaveProperty('title');
        expect(() => readFileSync(log, 'utf8')).toThrow();
        rmSync(dirname(log), { recursive: true, force: true });
    });

    test('a title the agent gives during the turn goes to the runtime, and the agent stops with the turn', async () => {
        const { given, title } = wanting();
        const { session } = use({ agentEnv: named }).start('title Dark mode toggle\nsay done', { title });
        const events = await collect(session);

        await session.close();

        expect(given).toEqual(['Dark mode toggle']);
        await until(() => !alive(pidOf(events)), 'the agent to stop');
    });

    test('an agent that names its session after the turn keeps running for the name, and stops when the runtime has it', async () => {
        const message = 'echo\nlate 300 Dark mode toggle\nsay done';
        const { given, title } = wanting(message.replace(/\s+/g, ' '));
        const { session } = use({ agentEnv: named }).start(message, { title });
        const events = await collect(session);
        const pid = pidOf(events);

        // The turn is over, and the run does not wait for the agent.
        await session.close();
        expect(events.at(-1)).toMatchObject({ type: 'done' });
        expect(alive(pid)).toBe(true);

        await until(() => given.includes('Dark mode toggle'), 'the name');
        // The message as a title came first and was not taken.
        expect(given).toEqual([message.replace(/\s+/g, ' '), 'Dark mode toggle']);
        await until(() => !alive(pid), 'the agent to stop');
    });

    test('an agent that never names its session is stopped when the wait is over', async () => {
        const { given, title } = wanting();
        const { session } = use({ agentEnv: named, titleWaitMs: 200 }).start('late 5000 Too late\nsay done', { title });
        const events = await collect(session);

        await session.close();
        expect(alive(pidOf(events))).toBe(true);
        await until(() => !alive(pidOf(events)), 'the agent to stop');
        expect(given).toEqual([]);
    });

    test('a verified close stops a process still waiting to name its session', async () => {
        const { title } = wanting();
        const { session } = use({ agentEnv: named }).start('late 5000 Too late\nsay done', { title });
        const events = await collect(session);
        const pid = pidOf(events);
        expect(alive(pid)).toBe(true);
        await session.close({ ensureStopped: true });
        expect(alive(pid)).toBe(false);
    });

    test('cancelling the run ends the wait', async () => {
        const { title } = wanting();
        const { session, abort } = use({ agentEnv: named }).start('late 5000 Too late\nsay done', { title });
        const events = await collect(session);

        await session.close();
        expect(alive(pidOf(events))).toBe(true);
        abort.abort();
        await until(() => !alive(pidOf(events)), 'the agent to stop');
    });

    test('a title the runtime fails to take does not end the turn', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            const onTitle = (): boolean => {
                throw new Error('the store is closed');
            };
            const { session } = use({ agentEnv: named, titleWaitMs: 200 }).start('title Dark mode toggle\nsay done', {
                title: { onTitle },
            });
            const events = await collect(session);

            await session.close();
            expect(events.at(-1)).toMatchObject({ type: 'done', result: 'done' });
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('the store is closed'));
            await until(() => !alive(pidOf(events)), 'the agent to stop');
        } finally {
            warn.mockRestore();
        }
    });

    test('a session that continues has its title already: it is given none to keep and is not waited for', async () => {
        const log = logPath();
        const { given, title } = wanting();
        const wants = use({ agentEnv: named }).start('late 5000 Too late\nsay done', {
            resumeSessionId: 'earlier-7',
            title,
        });
        const events = await collect(wants.session);

        await wants.session.close();
        // The agent stops with the turn, as one that is not waited for, not after the ten seconds of the wait.
        await until(() => !alive(pidOf(events)), 'the agent to stop');
        expect(given).toEqual([]);
        current?.stop();

        const keeps = use({ agentEnv: { ...named, FAKE_ACP_LOG: log } }).start('say done', {
            resumeSessionId: 'earlier-7',
            title: { keep: 'Fix the login form' },
        });

        await collect(keeps.session);
        await keeps.session.close();
        expect(() => readFileSync(log, 'utf8')).toThrow();
        rmSync(dirname(log), { recursive: true, force: true });
    });

    test('a session that was to continue and starts a new one is named like any new session', async () => {
        const log = logPath();
        const { session } = use({ agentEnv: { ...named, FAKE_ACP_LOST: '1', FAKE_ACP_LOG: log } }).start('say done', {
            resumeSessionId: 'earlier-7',
            title: { keep: 'Fix the login form' },
        });

        await collect(session);
        await session.close();
        expect(readFileSync(log, 'utf8')).toMatch(/^title fake-\d+ Fix the login form\n$/);
        rmSync(dirname(log), { recursive: true, force: true });
    });

    test('the runtime is told when the wait for a title is over and none was taken, and never when one was', async () => {
        const settled = mock();
        const { given, title } = wanting();
        const named1 = use({ agentEnv: named }).start('title Dark mode toggle\nsay done', {
            title: { ...title, onSettled: settled },
        });

        await collect(named1.session);
        await named1.session.close();
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(given).toEqual(['Dark mode toggle']);
        expect(settled).not.toHaveBeenCalled();
        current?.stop();

        // A name that comes after the turn, in the wait.
        const lateSettled = mock();
        const message = 'echo\nlate 300 Dark mode toggle\nsay done';
        const late = wanting(message.replace(/\s+/g, ' '));
        const later = use({ agentEnv: named }).start(message, { title: { ...late.title, onSettled: lateSettled } });

        await collect(later.session);
        await later.session.close();
        await until(() => late.given.includes('Dark mode toggle'), 'the name');
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(lateSettled).not.toHaveBeenCalled();
    });

    test('is told once, after the wait, by an agent that never names its session, and at the turn end by one that is not waited for', async () => {
        const settled = mock();
        const { title } = wanting();
        const slow = use({ agentEnv: named, titleWaitMs: 300 }).start('late 5000 Too late\nsay done', {
            title: { ...title, onSettled: settled },
        });
        const events = await collect(slow.session);

        await slow.session.close();
        // The turn is over and the agent is still waited for.
        expect(settled).not.toHaveBeenCalled();
        await until(() => settled.mock.calls.length === 1, 'the end of the wait');
        await until(() => !alive(pidOf(events)), 'the agent to stop');
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(settled).toHaveBeenCalledTimes(1);
        current?.stop();

        const quietSettled = mock();
        const quiet = use().start('say done', { title: { ...wanting().title, onSettled: quietSettled } });

        await collect(quiet.session);
        await quiet.session.close();
        await until(() => quietSettled.mock.calls.length === 1, 'the end of the turn');
    });

    test('is not told for a session that was cancelled', async () => {
        const settled = mock();
        const { session, abort } = use({ agentEnv: named }).start('late 5000 Too late\nsay done', {
            title: { ...wanting().title, onSettled: settled },
        });
        const events = await collect(session);

        await session.close();
        abort.abort();
        await until(() => !alive(pidOf(events)), 'the agent to stop');
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(settled).not.toHaveBeenCalled();
    });

    test('an agent that does not name sessions is not waited for, and a turn that failed is not either', async () => {
        const quiet = wanting();
        const first = use().start('say done', { title: quiet.title });
        const done = await collect(first.session);

        await first.session.close();
        await until(() => !alive(pidOf(done)), 'the agent to stop');
        current?.stop();

        const failing = wanting();
        const second = use({ agentEnv: named }).start('fail -32000 broken', { title: failing.title });
        const failed = await collect(second.session);

        await second.session.close();
        expect(failed.at(-1)).toMatchObject({ type: 'error' });
        await until(() => !alive(pidOf(failed)), 'the agent to stop');
    });
});

describe('the turn of an ACP v2 agent', () => {
    beforeEach(() => {
        speaking = 'v2';
    });
    afterEach(() => {
        speaking = 'v1';
    });

    const run = async (prompt: string, options?: Parameters<typeof rig>[0]) => {
        const { session } = use(options).start(prompt);
        const events = await collect(session);

        await session.close();

        return events;
    };

    test('a pause for a person (`requires_action`) is not the end of the turn: it goes on when the agent says `running`', async () => {
        const events = await run('say before\npause 150\nsay after');

        expect(textOf(events)).toBe('beforeafter');
        expect(types(events).filter(type => type === 'done')).toHaveLength(1);
        expect(events.at(-1)).toEqual({ type: 'done', result: 'after' });
    });

    test('an `idle` before the turn has begun is a snapshot of the session and not its end, with a stop reason (a repeated one carries the last) or without', async () => {
        for (const snapshot of ['1', 'reason']) {
            const events = await run('say hi', { agentEnv: { FAKE_ACP_SNAPSHOT: snapshot } });

            expect(events.at(-1)).toEqual({ type: 'done', result: 'hi' });
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
        }
    });

    test('a prompt the agent refuses ends the turn with its error and no `done`, whatever the agent was doing', async () => {
        const events = await run('say hi', { agentEnv: { FAKE_ACP_REJECT: '1' } });

        expect(types(events)).toEqual(['process', 'session', 'error']);
        expect(events.at(-1)).toMatchObject({ type: 'error', code: 'not_logged_in' });
    });

    test('work that starts blocked on a person (`requires_action` with no `running` before it) is a turn, and its `idle` ends it', async () => {
        const events = await run('say hi', { agentEnv: { FAKE_ACP_BLOCKED: '1' } });

        expect(events.at(-1)).toEqual({ type: 'done', result: 'hi' });
    });

    test('a message the agent sends whole, again and again with more of its text, is shown as it grows', async () => {
        const events = await run('say hello world', { agentEnv: { FAKE_ACP_WHOLE: '1' } });

        expect(
            events
                .filter(event => event.type === 'text')
                .map(event => event.type === 'text' && [event.delta, event.done])
        ).toEqual([
            ['hello ', false],
            ['world', false],
            ['', true],
        ]);
        expect(events.at(-1)).toEqual({ type: 'done', result: 'hello world' });
    });

    test('a turn that stops for a reason that is no answer fails with what the reason says', async () => {
        expect((await run('say partial\nstop max_tokens')).at(-1)).toMatchObject({
            type: 'error',
            message: expect.stringContaining('limit on the length of an answer'),
        });
        expect((await run('stop max_turn_requests')).at(-1)).toMatchObject({
            type: 'error',
            message: expect.stringContaining('limit on steps'),
        });
        expect((await run('stop refusal')).at(-1)).toMatchObject({ type: 'error', code: 'invalid_request' });
    });

    test("what the agent reports on the `idle` that ends the turn is the turn's usage, with no cost when the agent says none", async () => {
        const events = await run('usage 100 20 0');

        expect(events.filter(event => event.type === 'usage')).toEqual([
            { type: 'usage', model: 'fast', inputTokens: 100, outputTokens: 20, costUsd: 0 },
        ]);
    });
});

describe('an ACP v2 session that outlives its turn', () => {
    beforeEach(() => {
        speaking = 'v2';
    });
    afterEach(() => {
        speaking = 'v1';
    });

    /** Reads the session to its end in the background, so a test can send into it and watch what it says meanwhile. */
    function follow(session: EngineSession) {
        const events: EngineEvent[] = [];
        const ended = (async () => {
            for await (const event of session) {
                events.push(event);
            }
        })();
        const dones = () => events.filter(event => event.type === 'done');

        return {
            events,
            ended,
            dones,
            until: (count: number) => until(() => dones().length >= count, `${count} done events`, 8000),
        };
    }

    const pidOf = (events: EngineEvent[]) => events.find(event => event.type === 'process')?.pid ?? -1;

    test('retains a Claude session for an unsolicited idle compaction and closes on abort', async () => {
        const runtime = use({ backgroundHandoffMs: 30, agentEnv: { FAKE_ACP_IDLE_COMPACT_MS: '200' } });
        const resolve = runtime.registry.resolve.bind(runtime.registry);
        runtime.registry.resolve = () => resolve('fake-acp');
        const abort = new AbortController();
        const session = new AcpSession(
            { cwd: process.cwd(), prompt: 'say answer', tools: [], signal: abort.signal },
            {
                agentId: 'claude',
                registry: runtime.registry,
                bridge: runtime.bridge,
                env: process.env,
                costs: new Map(),
                downgraded: new Set(),
                clientVersion: 'test',
                backgroundHandoffMs: 30,
            }
        );
        const events: EngineEvent[] = [];
        let retained = false;
        const reading = (async () => {
            for await (const event of session) {
                events.push(event);
                if (event.type === 'done' && !retained) retained = session.retainIdle();
            }
        })();
        try {
            await until(
                () =>
                    events.some(event => event.type === 'tool' && event.name === 'compact' && event.state === 'done') &&
                    events.filter(event => event.type === 'done').length === 2,
                'the unsolicited compaction'
            );
            expect(retained).toBe(true);
            expect(events.filter(event => event.type === 'done')).toHaveLength(2);
        } finally {
            abort.abort();
            await reading;
            await session.close({ ensureStopped: true });
        }
        expect(alive(pidOf(events))).toBe(false);
    });

    const backgrounds = (events: EngineEvent[]) =>
        events.flatMap(event => (event.type === 'background' ? [event.items] : []));
    /** What the agent said, message by message, with a `done:<result>` where each `done` came. */
    const turns = (events: EngineEvent[]) => {
        const told: string[] = [];
        let open = '';

        for (const event of events) {
            if (event.type === 'text') {
                open += event.delta;

                if (event.done) {
                    told.push(open);
                    open = '';
                }
            } else if (event.type === 'done') {
                told.push(`done:${event.result}`);
            }
        }

        return told;
    };

    describe('background work', () => {
        test('a turn that started work says what is open before it says done, and leaves the process alive for the report that follows', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground terminal 500 sleep 5\nreport say all done'
            );
            const { events, ended, dones, until: untilDone } = follow(session);

            await untilDone(1);

            const pid = pidOf(events);
            const first = types(events);

            expect(first.slice(-2)).toEqual(['background', 'done']);
            expect(backgrounds(events)).toEqual([[{ id: 'term-1', kind: 'command', title: 'sleep 5' }]]);
            expect(dones()[0]).toEqual({ type: 'done', result: 'started' });
            // The turn is over and the process is not: the work it started runs on in it.
            expect(alive(pid)).toBe(true);

            await untilDone(2);

            // The list said the command ended before the report turn began, and the report is a turn of its own with its own `done`.
            expect(backgrounds(events)).toEqual([[{ id: 'term-1', kind: 'command', title: 'sleep 5' }], []]);
            expect(turns(events)).toEqual(['started', 'done:started', 'all done', 'done:all done']);
            expect(types(events).lastIndexOf('background')).toBeLessThan(types(events).lastIndexOf('text'));

            // Nothing is open and nothing runs: the session ends after the guard, and the process with it.
            await ended;
            await session.close();
            await until(() => !alive(pid), 'the agent to stop');
            // The process was told to the runtime once, at the start.
            expect(types(events).filter(type => type === 'process')).toHaveLength(1);
        });

        test("the report turn is a turn like any: its text, tools, usage and window map as a turn's do, and its cost is its own", async () => {
            const { session } = use({ backgroundHandoffMs: 200 }).start(
                'usage 10 2 0.01\nbackground terminal 100 sleep\nreport tool read {"file_path":"a"}\nreport say reported\nreport usage 30 4 0.02\nreport context 5000 200000'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);
            await ended;
            await session.close();

            const afterFirst = events.slice(types(events).indexOf('done') + 1);

            expect(
                afterFirst
                    .filter(event => event.type === 'tool')
                    .map(event => event.type === 'tool' && [event.name, event.state])
            ).toEqual([
                ['Read', 'running'],
                ['Read', 'done'],
            ]);
            expect(afterFirst.filter(event => event.type === 'usage')).toEqual([
                { type: 'usage', model: 'fast', inputTokens: 30, outputTokens: 4, costUsd: expect.closeTo(0.02, 6) },
            ]);
            // The `usage` directive reports a window of its own first (34 tokens), then the directive that follows it says 5000.
            expect(afterFirst.filter(event => event.type === 'context')).toEqual([
                { type: 'context', used: 34, size: 200000 },
                { type: 'context', used: 5000, size: 200000 },
            ]);
            expect(events.filter(event => event.type === 'usage')[0]).toEqual({
                type: 'usage',
                model: 'fast',
                inputTokens: 10,
                outputTokens: 2,
                costUsd: 0.01,
            });
            expect(afterFirst.at(-1)).toEqual({ type: 'done', result: 'reported' });
        });

        test("what a turn with no work open does is unchanged: the iterator is the reader's to stop at its `done`", async () => {
            const { session } = use().start('say plain');
            const events = await collect(session);

            await session.close();

            expect(types(events)).toEqual(['process', 'session', 'text', 'text', 'text', 'done']);
            expect(events.at(-1)).toEqual({ type: 'done', result: 'plain' });
        });

        test('an agent that has nothing open when its turn ends is ended by the guard, after the `done`, when the reader goes on', async () => {
            const { session } = use({ backgroundHandoffMs: 200 }).start('say plain');
            const started = Date.now();
            const { events, ended } = follow(session);

            await ended;
            await session.close();

            expect(events.at(-1)).toEqual({ type: 'done', result: 'plain' });
            expect(Date.now() - started).toBeGreaterThanOrEqual(200);
            await until(() => !alive(pidOf(events)), 'the agent to stop');
        });

        /** The id of the item of the first sub-agent the fake agent starts: the id of the call that started it. */
        const CALL_OF_CHILD_1 = 'toolu-child-1';

        test("a sub-agent is a `subagent` item named by its title and by the call that started it, and what it says on its own session is not the turn's", async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground subagent 300 Map the docs\nreport say mapped'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);
            await ended;
            await session.close();

            expect(backgrounds(events)).toEqual([
                [{ id: CALL_OF_CHILD_1, kind: 'subagent', title: 'Map the docs' }],
                [],
            ]);
            expect(turns(events.filter(event => !('agentId' in event)))).toEqual([
                'started',
                'done:started',
                'mapped',
                'done:mapped',
            ]);
            expect(textOf(events.filter(event => !('agentId' in event)))).not.toContain('Looking into');
        });

        test('a workflow is a `task` item named by its call, and the call goes on after the turn and ends with the work', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground workflow 300 Verify the docs\nreport say verified'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);
            await ended;
            await session.close();

            expect(backgrounds(events)).toEqual([
                [{ id: 'wf-1', kind: 'task', title: 'Workflow: Verify the docs' }],
                [],
            ]);

            const calls = events.flatMap(event =>
                event.type === 'tool' && event.toolCallId === 'wf-1' ? [event.state] : []
            );

            expect(calls).toEqual(['running', 'done']);
            // The call is still running when the first turn says `done`, and finished by the time of the report.
            expect(types(events).indexOf('done')).toBeLessThan(
                events.findIndex(
                    event => event.type === 'tool' && event.state === 'done' && event.toolCallId === 'wf-1'
                )
            );
        });

        test('a name that changes while the work is open is told again, though the list did not change', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground workflow 700 Verify\nretitle 300 Workflow: step 2\nreport say verified'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);
            await ended;
            await session.close();

            expect(backgrounds(events).map(items => items.map(item => item.title))).toEqual([
                ['Workflow: Verify'],
                ['Workflow: step 2'],
                [],
            ]);
        });

        test('the list is told again whenever it changes, and the session lives until the last item is gone', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground terminal 200 first\nbackground subagent 600 second\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(3);
            await ended;
            await session.close();

            const first: BackgroundItem = { id: 'term-1', kind: 'command', title: 'first' };
            const second: BackgroundItem = { id: 'toolu-child-2', kind: 'subagent', title: 'second' };

            expect(backgrounds(events)).toEqual([[first], [first, second], [second], []]);
            // The report of the first is a turn that goes by while the second is still open.
            expect(turns(events.filter(event => !('agentId' in event)))).toEqual([
                'started',
                'done:started',
                'reported',
                'done:reported',
                'second finished',
                'done:second finished',
            ]);
        });

        test('a report turn that says what the turn before it said is a message of its own: only a landed steer makes a repeat', async () => {
            const { session } = use({ backgroundHandoffMs: 200 }).start(
                'say same\nbackground terminal 100 sleep\nreport say same'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);
            await ended;
            await session.close();

            expect(turns(events)).toEqual(['same', 'done:same', 'same', 'done:same']);
        });

        test('a title and a command are one line and cut, and a name that is missing is the kind of work', async () => {
            const long = 'x'.repeat(300);
            const { session } = use({ backgroundHandoffMs: 200 }).start(
                `background terminal 100 echo   one   two ${long}\nreport none`
            );
            const { events, ended } = follow(session);

            await ended;
            await session.close();

            const [[item]] = backgrounds(events);

            expect(item.title.startsWith('echo one two xxx')).toBe(true);
            expect(item.title).toHaveLength(200);
            expect(item.title.endsWith('…')).toBe(true);
        });
    });

    describe('the handoff guard', () => {
        test('a `running` that comes inside the guard cancels it: the report turn is read', async () => {
            // The report begins 250 ms after the work ended, inside the 400 ms guard.
            const { session } = use({ backgroundHandoffMs: 400 }).start(
                'say started\nbackground terminal 100 sleep\ngap 250\nreport say in time'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);
            await ended;
            await session.close();

            expect(turns(events)).toEqual(['started', 'done:started', 'in time', 'done:in time']);
        });

        test('a session with nothing open that hears nothing within the guard ends, and a report that comes later is not read', async () => {
            const { session } = use({ backgroundHandoffMs: 150 }).start(
                'say started\nbackground terminal 100 sleep\ngap 800\nreport say too late'
            );
            const started = Date.now();
            const { events, ended } = follow(session);

            await ended;
            await session.close();

            expect(turns(events)).toEqual(['started', 'done:started']);
            // The work ended at 100 ms, and the guard ran from there: nothing ended the session before it.
            expect(Date.now() - started).toBeGreaterThanOrEqual(250);
            await until(() => !alive(pidOf(events)), 'the agent to stop');
        });

        test('the last work ending owes a report, which gets the longer wait: a report turn that begins after the guard is read, and the short guard runs after it', async () => {
            // The report begins 700 ms after the work ended, as the model's first output does: late for the 150 ms guard, inside the 3 s report wait.
            const { session } = use({ backgroundHandoffMs: 150, backgroundReportMs: 3000 }).start(
                'say started\nbackground terminal 100 sleep\ngap 700\nreport say late but read'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);

            const reported = Date.now();

            await ended;
            await session.close();

            expect(turns(events)).toEqual(['started', 'done:started', 'late but read', 'done:late but read']);
            // After the report nothing is owed any more: the session ended by the short guard, not by waiting out the report wait again.
            expect(Date.now() - reported).toBeLessThan(1500);
        });

        test('an agent that never reports ends after the report wait, and not before it', async () => {
            const { session } = use({ backgroundHandoffMs: 100, backgroundReportMs: 700 }).start(
                'say started\nbackground terminal 100 sleep\nreport none'
            );
            const started = Date.now();
            const { events, ended } = follow(session);

            await ended;
            await session.close();

            expect(turns(events)).toEqual(['started', 'done:started']);
            // The work ended at about 100 ms and the report wait ran from there.
            expect(Date.now() - started).toBeGreaterThanOrEqual(750);
            await until(() => !alive(pidOf(events)), 'the agent to stop');
        });

        test('a message sent while the report is owed does not spend it: the report that follows the answer still gets the long wait', async () => {
            // The work ends at 100 ms; the message goes in at 150 ms and is answered at once; the report begins at 900 ms, after the short guard that follows the answer.
            const { session } = use({ backgroundHandoffMs: 200, backgroundReportMs: 3000 }).start(
                'say started\nbackground terminal 100 sleep\ngap 900\nreport say late but read'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await Bun.sleep(150);
            expect(await session.send?.('say answered')).toBe(true);
            await untilDone(3);
            await ended;
            await session.close();

            expect(turns(events)).toEqual([
                'started',
                'done:started',
                'answered',
                'done:answered',
                'late but read',
                'done:late but read',
            ]);
        });

        test('the guard does not run while work is open: a session waits as long as the agent says', async () => {
            const { session } = use({ backgroundHandoffMs: 100 }).start(
                'say started\nbackground terminal 700 long\nreport say finally'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            // Well beyond the guard, and the session is open.
            await Bun.sleep(400);
            expect(alive(pidOf(events))).toBe(true);

            await untilDone(2);
            await ended;
            await session.close();
            expect(turns(events)).toEqual(['started', 'done:started', 'finally', 'done:finally']);
        });

        test('a report turn that starts new work keeps the session open for it', async () => {
            const { session } = use({ backgroundHandoffMs: 250 }).start(
                'say one\nbackground terminal 100 first\nreport say two\nreport background terminal 300 second'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(3);
            await ended;
            await session.close();

            expect(turns(events)).toEqual([
                'one',
                'done:one',
                'two',
                'done:two',
                'second finished',
                'done:second finished',
            ]);
            expect(backgrounds(events).map(items => items.map(item => item.title))).toEqual([
                ['first'],
                [],
                ['second'],
                [],
            ]);
        });
    });

    describe('timers inside the agent (a Monitor, a wakeup)', () => {
        const MONITOR = 'toolu-monitor-1';
        const monitor = (title: string, id = MONITOR): BackgroundItem => ({
            id,
            kind: 'task',
            title: `Monitor: ${title}`,
        });
        const wakeup = (title: string, id = 'toolu-wakeup-1'): BackgroundItem => ({
            id,
            kind: 'task',
            title: `Wakeup: ${title}`,
        });
        const indexOfBackground = (events: EngineEvent[], items: BackgroundItem[]) =>
            events.findIndex(
                event => event.type === 'background' && JSON.stringify(event.items) === JSON.stringify(items)
            );
        const gap = 'gap 300';

        /**
         * Records the timers started with the length `ms`, and whether each was cleared or went off: how a test tells that a deadline does not outlive the session
         * (its handle is unref'd either way, so only the clear says it was let go).
         */
        function watchTimers(ms: number) {
            const started: ReturnType<typeof setTimeout>[] = [];
            const cleared = new Set<unknown>();
            const set = globalThis.setTimeout;
            const clear = globalThis.clearTimeout;
            const setSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
                handler: () => void,
                delay?: number,
                ...rest: unknown[]
            ) => {
                const handle = (set as (...args: unknown[]) => ReturnType<typeof setTimeout>)(handler, delay, ...rest);

                if (delay === ms) {
                    started.push(handle);
                }

                return handle;
            }) as unknown as typeof setTimeout);
            const clearSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(((
                handle: ReturnType<typeof setTimeout>
            ) => {
                cleared.add(handle);
                clear(handle);
            }) as unknown as typeof clearTimeout);

            return {
                started,
                cleared,
                stop: () => {
                    setSpy.mockRestore();
                    clearSpy.mockRestore();
                },
            };
        }

        test('a completed Monitor is a task item before the turn says done, its ticks are turns of the agent, and the item leaves at its time, which owes the notice', async () => {
            const { session } = use({ backgroundHandoffMs: 200, backgroundReportMs: 3000 }).start(
                `say watching\n${gap}\nmonitor 1200 400 watch the build`
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);

            const pid = pidOf(events);

            // Told before the `done`, which is what keeps the session open past the turn.
            expect(indexOfBackground(events, [monitor('watch the build')])).toBeGreaterThan(-1);
            expect(indexOfBackground(events, [monitor('watch the build')])).toBeLessThan(types(events).indexOf('done'));
            expect(alive(pid)).toBe(true);

            await ended;
            await session.close();

            expect(turns(events)).toEqual([
                'watching',
                'done:watching',
                'tick 1',
                'done:tick 1',
                'tick 2',
                'done:tick 2',
                'Monitor watch the build ended',
                'done:Monitor watch the build ended',
            ]);
            expect(backgrounds(events)).toEqual([[monitor('watch the build')], []]);
            // The time came before the agent said anything of it, and the notice that follows is read.
            expect(indexOfBackground(events, [])).toBeLessThan(
                events.findIndex(event => event.type === 'text' && event.delta.includes('ended'))
            );
            // Each tick, and the notice, is told by a `done` of its own, in a turn the agent started.
            expect(events.filter(event => event.type === 'done')).toHaveLength(4);
            await until(() => !alive(pid), 'the agent to stop');
        });

        test('the item is told as soon as the call completes, whatever the turn says after it', async () => {
            const { session, abort } = use({ backgroundHandoffMs: 200 }).start(
                'monitor 30000 0 early\nsay after the call'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);

            const told = indexOfBackground(events, [monitor('early')]);

            expect(told).toBeGreaterThan(-1);
            expect(told).toBeLessThan(
                events.findIndex(event => event.type === 'text' && event.delta.startsWith('after'))
            );

            abort.abort();
            await ended;
            await session.close();
        });

        test('the session is held until the time the call named, not the guard: nothing ends it before, and it ends after the notice', async () => {
            const { session } = use({ backgroundHandoffMs: 100, backgroundReportMs: 3000 }).start(
                `say watching\n${gap}\nmonitor 1500 0 quiet`
            );
            const started = Date.now();
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            // Well past the guard, with no tick and nothing open in the agent's own list.
            await Bun.sleep(600);
            expect(alive(pidOf(events))).toBe(true);
            expect(backgrounds(events)).toEqual([[monitor('quiet')]]);

            await ended;
            await session.close();

            expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
            expect(turns(events)).toEqual([
                'watching',
                'done:watching',
                'Monitor quiet ended',
                'done:Monitor quiet ended',
            ]);
        });

        test('a ScheduleWakeup is a task item until the wakeup the call says is due, and the turn it starts is read', async () => {
            const { session } = use({ backgroundHandoffMs: 200, backgroundReportMs: 3000 }).start(
                `say armed\n${gap}\nwakeup 1 check the deploy`
            );
            const started = Date.now();
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            expect(indexOfBackground(events, [wakeup('check the deploy')])).toBeLessThan(types(events).indexOf('done'));

            await ended;
            await session.close();

            expect(turns(events)).toEqual([
                'armed',
                'done:armed',
                'woke: check the deploy',
                'done:woke: check the deploy',
            ]);
            expect(backgrounds(events)).toEqual([[wakeup('check the deploy')], []]);
            expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
        });

        test('a wakeup whose turn schedules the next one keeps the session open: the new item is told before that turn says idle', async () => {
            const { session } = use({ backgroundHandoffMs: 200, backgroundReportMs: 3000 }).start(
                `say armed\n${gap}\nonwake say woke first\nonwake wakeup 1 second\nwakeup 1 first`
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(3);
            await ended;
            await session.close();

            expect(turns(events)).toEqual([
                'armed',
                'done:armed',
                'woke first',
                'done:woke first',
                'woke: second',
                'done:woke: second',
            ]);
            expect(backgrounds(events)).toEqual([[wakeup('first')], [], [wakeup('second', 'toolu-wakeup-2')], []]);
            // The second is told in the first wake turn, before its `done`.
            const second = indexOfBackground(events, [wakeup('second', 'toolu-wakeup-2')]);

            expect(second).toBeGreaterThan(
                events.findIndex(event => event.type === 'text' && event.delta === 'woke first')
            );
            expect(second).toBeLessThan(events.findIndex((event, index) => event.type === 'done' && index > second));
        });

        test('a time that comes while a turn runs waits for the turn: the item stays until its `done`, and the notice that follows is read', async () => {
            // The monitor ends after 500 ms, in the middle of the turn that started it, which goes on for 800 ms more.
            const { session } = use({ backgroundHandoffMs: 200, backgroundReportMs: 3000 }).start(
                'monitor 500 0 slow\nsleep 800\nsay still here'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await ended;
            await session.close();

            expect(turns(events)).toEqual([
                'still here',
                'done:still here',
                'Monitor slow ended',
                'done:Monitor slow ended',
            ]);
            expect(backgrounds(events)).toEqual([[monitor('slow')], []]);
            // The list lost the item after the turn's `done`, not under it: the runtime saw the item at `done` and kept the session.
            expect(indexOfBackground(events, [])).toBeGreaterThan(types(events).indexOf('done'));
        });

        test('a time that comes while the answer to a message is on its way waits for it too', async () => {
            // The agent takes the message 1.2 s after it is sent; the monitor's time comes 0.4 s after it started, and the notice turn begins after the answer.
            const { session } = use({
                backgroundHandoffMs: 200,
                backgroundReportMs: 4000,
                agentEnv: { FAKE_ACP_SLOW: '1200' },
            }).start('say watching\ngap 2000\nmonitor 400 0 slowed');
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            expect(await session.send?.('say answered')).toBe(true);
            await ended;
            await session.close();

            expect(turns(events)).toEqual([
                'watching',
                'done:watching',
                'answered',
                'done:answered',
                'Monitor slowed ended',
                'done:Monitor slowed ended',
            ]);
            // The list lost the item after the `done` of that answer, not before it.
            expect(indexOfBackground(events, [])).toBeGreaterThan(
                events.findIndex(event => event.type === 'done' && event.result === 'answered')
            );
        });

        test('a time that comes while the `done` waits for a steer the agent folded into the turn waits for it too', async () => {
            // The steer lands in a turn that says no more, so its `done` waits the guard (500 ms) for a second turn that never comes; the monitor's time comes in that wait.
            const { session } = use({ backgroundHandoffMs: 500, backgroundReportMs: 3000 }).start(
                'gap 400\nmonitor 500 0 folded\nsay first\nsleep 200\nsay last'
            );
            const { events, ended, until: untilDone } = follow(session);

            await until(() => textOf(events).includes('first'), 'the agent to say first');
            expect(await session.steer?.('say steered')).toBe(true);
            await untilDone(1);
            await ended;
            await session.close();

            expect(turns(events)).toEqual([
                'first',
                'steered',
                'last',
                'done:last',
                'Monitor folded ended',
                'done:Monitor folded ended',
            ]);
            expect(backgrounds(events)).toEqual([[monitor('folded')], []]);
            // The runtime saw the item at the `done` and kept the session: the list lost it after.
            expect(indexOfBackground(events, [])).toBeGreaterThan(types(events).indexOf('done'));
        });

        test('two items hold the session until the last one: the first to lapse leaves the other', async () => {
            const { session } = use({ backgroundHandoffMs: 200, backgroundReportMs: 3000 }).start(
                `say armed\n${gap}\nmonitor 600 0 short\nmonitor 1400 0 long`
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await ended;
            await session.close();

            const short = monitor('short');
            const long = monitor('long', 'toolu-monitor-2');

            expect(backgrounds(events)).toEqual([[short], [short, long], [long], []]);
            expect(turns(events)).toEqual([
                'armed',
                'done:armed',
                'Monitor short ended',
                'done:Monitor short ended',
                'Monitor long ended',
                'done:Monitor long ended',
            ]);
        });

        test('a call that failed, was cancelled or names no end holds nothing: the session ends at its guard', async () => {
            for (const script of [
                'ending failed\nmonitor 5000 0 refused',
                'ending cancelled\nwakeup 5 refused',
                'monitor persistent forever',
            ]) {
                const { session } = use({ backgroundHandoffMs: 200, backgroundReportMs: 3000 }).start(
                    `say asked\n${script}`
                );
                const started = Date.now();
                const { events, ended } = follow(session);

                await ended;
                await session.close();
                current?.stop();

                expect(backgrounds(events)).toEqual([]);
                expect(turns(events)).toEqual(['asked', 'done:asked']);
                expect(Date.now() - started).toBeLessThan(3000);
                await until(() => !alive(pidOf(events)), 'the agent to stop');
            }
        });

        test('a wakeup whose result does not say when is held for the delay it asked for and the minute the tool rounds it up by', async () => {
            const { session, abort } = use({ backgroundHandoffMs: 200 }).start(
                'say asked\nending plain\nwakeup 5 vague'
            );
            const { events, until: untilDone } = follow(session);

            await untilDone(1);
            expect(backgrounds(events)).toEqual([[wakeup('vague')]]);

            abort.abort();
            await session.close();
        });

        test('the agent listing the call itself is the one that knows: its entry stands for the call, the item the mapper held is gone, and it does not come back', async () => {
            const { session } = use({ backgroundHandoffMs: 200, backgroundReportMs: 3000 }).start(
                `say watching\n${gap}\nlisted\nmonitor 800 0 listed`
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await ended;
            await session.close();

            // One item, the call's own, with the name the mapper gave it, until the agent's list loses it.
            expect(backgrounds(events)).toEqual([[monitor('listed')], []]);
            expect(turns(events)).toEqual(['watching', 'done:watching', 'listed finished', 'done:listed finished']);
        });

        test('cancelling the run, closing the session and the process leaving let every deadline go', async () => {
            const watch = watchTimers(31_000);

            try {
                // Cancel.
                const first = use({ backgroundHandoffMs: 200 }).start(
                    'say asked\nmonitor 31000 0 cancelled\nwakeup 31 also'
                );
                const one = follow(first.session);

                await one.until(1);
                expect(watch.started).toHaveLength(2);
                // They never keep the daemon alive: a session whose process was killed with the daemon leaves no timer behind.
                expect(watch.started.every(handle => !(handle as unknown as { hasRef(): boolean }).hasRef())).toBe(
                    true
                );
                first.abort.abort();
                await one.ended;
                await first.session.close();
                expect(watch.started.every(handle => watch.cleared.has(handle))).toBe(true);
                expect(types(one.events)).not.toContain('error');
                expect(one.dones()).toHaveLength(1);
                current?.stop();

                // Close.
                watch.started.length = 0;
                watch.cleared.clear();

                const second = use({ backgroundHandoffMs: 200 }).start('say asked\nmonitor 31000 0 closed');
                const two = follow(second.session);

                await two.until(1);
                expect(watch.started).toHaveLength(1);
                await second.session.close();
                await two.ended;
                expect(watch.started.every(handle => watch.cleared.has(handle))).toBe(true);
                current?.stop();

                // The process leaves: a failure, and the deadline goes with it.
                watch.started.length = 0;
                watch.cleared.clear();

                const third = use({ backgroundHandoffMs: 200 }).start('say asked\nmonitor 31000 0 dies\ndie 200');
                const three = follow(third.session);

                await three.ended;
                await third.session.close();
                expect(watch.started).toHaveLength(1);
                expect(watch.started.every(handle => watch.cleared.has(handle))).toBe(true);
                expect(three.events.at(-1)).toMatchObject({ type: 'error', code: 'process_crashed' });
                expect(three.dones()).toHaveLength(1);
            } finally {
                watch.stop();
            }
        });

        test('a message while the session is held is answered, and the item stays', async () => {
            const { session, abort } = use({ backgroundHandoffMs: 200, backgroundReportMs: 3000 }).start(
                `say watching\n${gap}\nmonitor 20000 0 long`
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            expect(await session.send?.('say answered')).toBe(true);
            await untilDone(2);

            expect(turns(events)).toEqual(['watching', 'done:watching', 'answered', 'done:answered']);
            expect(backgrounds(events)).toEqual([[monitor('long')]]);
            expect(alive(pidOf(events))).toBe(true);

            abort.abort();
            await ended;
            await session.close();
        });
    });

    describe('sub-agents', () => {
        const CALL = 'toolu-child-1';
        const own = (events: EngineEvent[], agentId = 'child-1') =>
            events.filter(event => 'agentId' in event && event.agentId === agentId);
        /** The card of the call that started a sub-agent, as the parent's stream shows it, by the state it passed through. */
        const card = (events: EngineEvent[], id = CALL) =>
            events.flatMap(event =>
                event.type === 'tool' && event.toolCallId === id && event.agentId === undefined ? [event] : []
            );
        const subagents = (events: EngineEvent[]) => events.filter(event => event.type === 'subagent');

        test('a foreground sub-agent has a card and a child run with its calls, and both end with its report, while the turn goes on around it', async () => {
            const { session } = use().start('say before\nsubagent 200 Map the docs\nsay after');
            const events = await collect(session);

            await session.close();

            // The parent is never shown the call: the card is made from the announcement and the prompt, and names the call by the prompt's message.
            expect(card(events)).toEqual([
                {
                    type: 'tool',
                    toolCallId: CALL,
                    name: 'Agent',
                    input: {
                        subagent_type: 'general-purpose',
                        description: 'Map the docs',
                        prompt: 'Do this: Map the docs',
                    },
                    state: 'running',
                },
                {
                    type: 'tool',
                    toolCallId: CALL,
                    name: 'Agent',
                    input: {
                        subagent_type: 'general-purpose',
                        description: 'Map the docs',
                        prompt: 'Do this: Map the docs',
                    },
                    state: 'done',
                    output: 'Map the docs finished',
                },
            ]);
            expect(subagents(events)).toEqual([
                {
                    type: 'subagent',
                    agentId: 'child-1',
                    parentToolCallId: CALL,
                    name: 'general-purpose',
                    description: 'Map the docs',
                    prompt: 'Do this: Map the docs',
                    state: 'running',
                    stoppable: true,
                },
                {
                    type: 'subagent',
                    agentId: 'child-1',
                    parentToolCallId: CALL,
                    name: 'general-purpose',
                    state: 'done',
                    summary: 'Map the docs finished',
                },
            ]);
            // What the child says, calls and reports is its own, in the order it came; the parent's own words are around it.
            expect(
                own(events).map(event =>
                    event.type === 'text'
                        ? ['text', event.delta, event.done]
                        : event.type === 'tool'
                          ? ['tool', event.name, event.state]
                          : [event.type]
                )
            ).toEqual([
                ['subagent'],
                ['text', 'Looking into Map the docs', false],
                ['text', '', true],
                ['tool', 'Bash', 'running'],
                ['tool', 'Bash', 'done'],
                ['text', 'Map the docs finished', false],
                ['text', '', true],
                ['subagent'],
            ]);
            expect(own(events).find(event => event.type === 'tool' && event.state === 'done')).toMatchObject({
                output: 'Map the docs\n',
            });
            expect(turns(events.filter(event => !('agentId' in event)))).toEqual(['before', 'after', 'done:after']);
            expect(backgrounds(events)).toEqual([]);
        });

        test('a foreground sub-agent that was cancelled or failed ends its run and its card so, and sends no report', async () => {
            const { session } = use().start(
                'outcome cancelled\nsubagent 100 First\noutcome error\nsubagent 100 Second\nsay after'
            );
            const events = await collect(session);

            await session.close();

            expect(
                subagents(events).map(event => event.type === 'subagent' && [event.agentId, event.state, event.summary])
            ).toEqual([
                ['child-1', 'running', undefined],
                ['child-1', 'cancelled', undefined],
                ['child-2', 'running', undefined],
                ['child-2', 'error', 'The sub-agent failed'],
            ]);
            expect(card(events).map(event => (event.state === 'running' ? 'running' : event.error))).toEqual([
                'running',
                STOPPED_TOOL,
            ]);
            expect(card(events, 'toolu-child-2').at(-1)).toMatchObject({
                state: 'error',
                error: 'The sub-agent failed',
            });
            // Nothing was reported, so nothing is said as the report.
            expect(
                own(events)
                    .filter(event => event.type === 'text')
                    .map(event => event.type === 'text' && event.delta)
            ).toEqual(['Looking into First', '']);
        });

        test('a background sub-agent keeps its card running after the turn, takes its calls and report after it, and the list ends it', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground subagent 400 Map the docs\nreport say mapped'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);

            const afterFirst = events.length;

            await untilDone(2);
            await ended;
            await session.close();

            // The turn was over when its child's calls were made: they come after the first `done`, with the child's id.
            expect(
                events
                    .slice(afterFirst)
                    .filter(event => event.type === 'tool' && event.agentId === 'child-1')
                    .map(event => event.type === 'tool' && [event.name, event.state])
            ).toEqual([
                ['Bash', 'running'],
                ['Bash', 'done'],
            ]);
            expect(
                events
                    .slice(0, afterFirst)
                    .filter(event => event.type === 'tool')
                    .map(event => event.type === 'tool' && event.state)
            ).toEqual(['running']);
            // The layer does not end the child run: the runtime does, when the list loses the sub-agent (a sub-agent can be woken a moment after it stops).
            expect(subagents(events).map(event => event.type === 'subagent' && event.state)).toEqual(['running']);
            expect(card(events).map(event => event.state)).toEqual(['running', 'done']);
            expect(card(events).at(-1)).toMatchObject({ output: 'Map the docs finished' });
            expect(backgrounds(events)).toEqual([[{ id: CALL, kind: 'subagent', title: 'Map the docs' }], []]);
            // The card says it is done before the list says nothing is open.
            expect(
                events.findIndex(event => event.type === 'tool' && event.state === 'done' && event.toolCallId === CALL)
            ).toBeLessThan(events.findIndex(event => event.type === 'background' && event.items.length === 0));
        });

        test('two sub-agents at once each have their own card, child run and calls', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground subagent 300 First\nbackground subagent 600 Second\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);
            await ended;
            await session.close();

            expect(
                subagents(events).map(
                    event => event.type === 'subagent' && [event.agentId, event.parentToolCallId, event.description]
                )
            ).toEqual([
                ['child-1', 'toolu-child-1', 'First'],
                ['child-2', 'toolu-child-2', 'Second'],
            ]);
            expect(own(events, 'child-1').filter(event => event.type === 'tool')).toHaveLength(2);
            expect(own(events, 'child-2').filter(event => event.type === 'tool')).toHaveLength(2);
            expect(card(events, 'toolu-child-1').map(event => event.state)).toEqual(['running', 'done']);
            expect(card(events, 'toolu-child-2').map(event => event.state)).toEqual(['running', 'done']);
            expect(backgrounds(events).map(items => items.map(item => item.id))).toEqual([
                ['toolu-child-1'],
                ['toolu-child-1', 'toolu-child-2'],
                ['toolu-child-2'],
                [],
            ]);
        });

        test('a sub-agent that is woken at once after it stopped shows its card done and running again, and is out of the list and back in it', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nflap\nbackground subagent 300 Waits for its command\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);
            await ended;
            await session.close();

            const ids = backgrounds(events).map(items => items.map(item => item.id));

            // Listed, then out and in again, then out for good.
            expect(ids).toEqual([[CALL], [], [CALL], []]);
            expect(card(events).map(event => event.state)).toEqual(['running', 'done', 'running', 'done']);
            expect(subagents(events).map(event => event.type === 'subagent' && event.state)).toEqual(['running']);
        });

        test('what a session says that no `subagent_update` announced is not read', async () => {
            const { session } = use().start('stray hello\nsay own words');
            const events = await collect(session);

            await session.close();

            expect(textOf(events)).toBe('own words');
        });

        test('a message sent while a background sub-agent works is answered, and the sub-agent goes on', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground subagent 700 Slow work\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            expect(await session.send!('say answered')).toBe(true);
            await untilDone(2);

            expect(turns(events.filter(event => !('agentId' in event)))).toEqual([
                'started',
                'done:started',
                'answered',
                'done:answered',
            ]);
            // The child was not told anything by it and has not ended.
            expect(subagents(events).map(event => event.type === 'subagent' && event.state)).toEqual(['running']);

            await untilDone(3);
            await ended;
            await session.close();
            expect(own(events).filter(event => event.type === 'tool' && event.state === 'done')).toHaveLength(1);
        });
    });

    describe('stopping one sub-agent', () => {
        const own = (events: EngineEvent[], agentId: string) =>
            events.filter(event => 'agentId' in event && event.agentId === agentId);
        const card = (events: EngineEvent[], id: string) =>
            events.flatMap(event =>
                event.type === 'tool' && event.toolCallId === id && event.agentId === undefined ? [event] : []
            );
        const states = (events: EngineEvent[], agentId: string) =>
            own(events, agentId).flatMap(event => (event.type === 'subagent' ? [event.state] : []));
        const sessionTurns = (events: EngineEvent[]) => turns(events.filter(event => !('agentId' in event)));

        /** A file the fake agent writes the `session/cancel`s it gets to, with what it says. */
        function cancels() {
            const dir = mkdtempSync(join(tmpdir(), 'clowdy-stop-'));
            const log = join(dir, 'cancels');

            return {
                log,
                lines: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
                clean: () => rmSync(dir, { recursive: true, force: true }),
            };
        }

        test("asks the agent to cancel that sub-agent's session alone: it ends cancelled with its card stopped and its call cancelled, the list loses it, and its sibling and the session go on", async () => {
            const { log, lines, clean } = cancels();
            const { session } = use({ backgroundHandoffMs: 300, agentEnv: { FAKE_ACP_LOG: log } }).start(
                'say started\nbackground subagent 5000 First\nbackground subagent 1200 Second\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 2, 'both sub-agents to be listed');
            await until(
                () => own(events, 'child-1').some(event => event.type === 'tool'),
                'the sub-agent to make its call'
            );
            expect(await session.stopItem!('child-1')).toBe(true);
            await until(() => states(events, 'child-1').includes('cancelled'), 'the sub-agent to end');

            // The first is over (it did not wait for its 5 s), the second is not touched.
            expect(states(events, 'child-1')).toEqual(['running', 'cancelled']);
            expect(states(events, 'child-2')).toEqual(['running']);
            expect(
                card(events, 'toolu-child-1').map(event => (event.state === 'error' ? event.error : event.state))
            ).toEqual(['running', STOPPED_TOOL]);
            expect(
                own(events, 'child-1')
                    .filter(event => event.type === 'tool')
                    .at(-1)
            ).toMatchObject({ name: 'Bash', state: 'error', error: STOPPED_TOOL });
            await until(() => backgrounds(events).at(-1)?.length === 1, 'the list to lose it');
            expect(backgrounds(events).at(-1)).toEqual([{ id: 'toolu-child-2', kind: 'subagent', title: 'Second' }]);
            // Only its session was cancelled, not the parent's.
            expect(lines()).toEqual(['cancel child-1']);

            // The agent owes the report of what stopped like any work that ended; the session lives on for the other, and its own report follows.
            await untilDone(3);
            await ended;
            await session.close();

            expect(sessionTurns(events)).toEqual([
                'started',
                'done:started',
                'reported',
                'done:reported',
                'Second finished',
                'done:Second finished',
            ]);
            expect(states(events, 'child-2')).toEqual(['running']);
            expect(card(events, 'toolu-child-2').map(event => event.state)).toEqual(['running', 'done']);
            expect(lines()).toEqual(['cancel child-1']);
            clean();
        });

        test('answers false for a sub-agent that has ended, and sends nothing a second time', async () => {
            const { log, lines, clean } = cancels();
            const { session } = use({ backgroundHandoffMs: 300, agentEnv: { FAKE_ACP_LOG: log } }).start(
                'say started\nbackground subagent 5000 First\nbackground subagent 900 Second\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 2, 'both sub-agents to be listed');
            expect(await session.stopItem!('child-1')).toBe(true);
            await until(() => states(events, 'child-1').includes('cancelled'), 'the sub-agent to end');
            expect(await session.stopItem!('child-1')).toBe(false);
            expect(lines()).toEqual(['cancel child-1']);

            // One that finished by itself is no more open than one that was stopped: its parent's list lost it.
            await until(() => card(events, 'toolu-child-2').at(-1)?.state === 'done', 'the sibling to finish');
            expect(await session.stopItem!('child-2')).toBe(false);
            expect(lines()).toEqual(['cancel child-1']);
            await untilDone(3);
            await ended;
            await session.close();
            clean();
        });

        test('sends nothing for a sub-agent nobody announced, nor for one its parent did not let the client cancel', async () => {
            const { log, lines, clean } = cancels();
            const { session } = use({ backgroundHandoffMs: 300, agentEnv: { FAKE_ACP_LOG: log } }).start(
                'say started\nlocked\nbackground subagent 700 Locked\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 1, 'the sub-agent to be listed');

            expect(await session.stopItem!('child-1')).toBe(false);
            expect(await session.stopItem!('fake-1')).toBe(false);
            expect(await session.stopItem!('nobody')).toBe(false);
            expect(lines()).toEqual([]);
            // The runtime was told it cannot be stopped alone: its `running` event does not say it can.
            expect(own(events, 'child-1').find(event => event.type === 'subagent')).toEqual({
                type: 'subagent',
                agentId: 'child-1',
                parentToolCallId: 'toolu-child-1',
                name: 'general-purpose',
                description: 'Locked',
                prompt: 'Do this: Locked',
                state: 'running',
            });

            await untilDone(2);
            await ended;
            await session.close();
            expect(states(events, 'child-1')).toEqual(['running']);
            clean();
        });

        test('stops a foreground sub-agent alone: the turn it was in goes on and ends with an answer, not a cancel', async () => {
            const { log, lines, clean } = cancels();
            const { session } = use({ agentEnv: { FAKE_ACP_LOG: log } }).start(
                'say before\nsubagent 3000 Map the docs\nsay after'
            );
            const { events, ended, until: untilDone } = follow(session);

            await until(() => states(events, 'child-1').includes('running'), 'the sub-agent to start');
            expect(await session.stopItem!('child-1')).toBe(true);
            await untilDone(1);
            await ended;
            await session.close();

            expect(states(events, 'child-1')).toEqual(['running', 'cancelled']);
            expect(card(events, 'toolu-child-1').at(-1)).toMatchObject({ state: 'error', error: STOPPED_TOOL });
            expect(events.at(-1)).toEqual({ type: 'done', result: 'after' });
            expect(types(events)).not.toContain('error');
            expect(lines()).toEqual(['cancel child-1']);
            clean();
        });

        test('answers false once the session is over, and for a session that never started its agent', async () => {
            const { session } = use().start('say plain');
            const never = use().start('say plain');

            expect(await never.session.stopItem!('child-1')).toBe(false);
            await collect(session);
            await session.close();
            expect(await session.stopItem!('child-1')).toBe(false);
            await never.session.close();
        });
    });

    /** A file the fake agent writes what it is asked to do to (`session/cancel`, `terminal/cancel`, a steer, a held prompt), a line each. */
    function agentLog() {
        const dir = mkdtempSync(join(tmpdir(), 'clowdy-agent-log-'));
        const log = join(dir, 'log');

        return {
            log,
            lines: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
            clean: () => rmSync(dir, { recursive: true, force: true }),
        };
    }

    describe('stopping one background command', () => {
        const cancelling = { FAKE_ACP_TERMINAL_CANCEL: '1' };

        test('asks the agent to cancel that terminal alone: the list loses it, the session and the other command go on, and no report is owed for it', async () => {
            const { log, lines, clean } = agentLog();
            const { session } = use({
                backgroundHandoffMs: 300,
                backgroundReportMs: 4000,
                agentEnv: { ...cancelling, FAKE_ACP_LOG: log },
            }).start(
                'say started\nbackground terminal 5000 first\nbackground terminal 900 second\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 2, 'both commands to be listed');

            // The agent said it can cancel them, and the runtime was told: that is what a row's Stop is offered for.
            expect(backgrounds(events).at(-1)).toEqual([
                { id: 'term-1', kind: 'command', title: 'first', canStopAlone: true },
                { id: 'term-2', kind: 'command', title: 'second', canStopAlone: true },
            ]);
            expect(await session.stopItem!('term-1')).toBe(true);
            await until(() => backgrounds(events).at(-1)?.length === 1, 'the list to lose it');
            expect(backgrounds(events).at(-1)).toEqual([
                { id: 'term-2', kind: 'command', title: 'second', canStopAlone: true },
            ]);
            expect(lines()).toEqual(['terminal-cancel term-1']);
            expect(alive(pidOf(events))).toBe(true);

            // The other one ends on its own and is reported as usual; the one that was stopped is not part of that report.
            await untilDone(2);
            await ended;
            await session.close();
            expect(turns(events)).toEqual(['started', 'done:started', 'reported', 'done:reported']);
            clean();
        });

        test('the last command stopped owes the agent no report: the session ends after the short guard, not after the wait for a report', async () => {
            const { session } = use({ backgroundHandoffMs: 200, backgroundReportMs: 6000, agentEnv: cancelling }).start(
                'say started\nbackground terminal 8000 first\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 1, 'the command to be listed');

            const stopped = Date.now();

            expect(await session.stopItem!('term-1')).toBe(true);
            await ended;
            await session.close();

            expect(backgrounds(events).at(-1)).toEqual([]);
            expect(turns(events)).toEqual(['started', 'done:started']);
            expect(Date.now() - stopped).toBeLessThan(3000);
        });

        test('a terminal the agent did not say it can cancel is not asked about, and the item does not say it can be stopped alone', async () => {
            const { log, lines, clean } = agentLog();
            const { session } = use({ backgroundHandoffMs: 300, agentEnv: { FAKE_ACP_LOG: log } }).start(
                'say started\nbackground terminal 600 plain\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 1, 'the command to be listed');
            expect(backgrounds(events).at(-1)).toEqual([{ id: 'term-1', kind: 'command', title: 'plain' }]);
            expect(await session.stopItem!('term-1')).toBe(false);
            expect(lines()).toEqual([]);
            await untilDone(2);
            await ended;
            await session.close();
            clean();
        });

        test('a terminal the agent says is gone answers false, with the item still listed and nothing thrown', async () => {
            const { log, lines, clean } = agentLog();
            const { session } = use({
                backgroundHandoffMs: 300,
                agentEnv: { FAKE_ACP_TERMINAL_CANCEL: 'refuse', FAKE_ACP_LOG: log },
            }).start('say started\nbackground terminal 700 plain\nreport say reported');
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 1, 'the command to be listed');
            expect(await session.stopItem!('term-1')).toBe(false);
            expect(lines()).toEqual(['terminal-cancel term-1']);
            expect(backgrounds(events).at(-1)).toHaveLength(1);
            await untilDone(2);
            await ended;
            await session.close();
            clean();
        });

        test('answers false for a command that ended, and for one nobody listed, without asking the agent', async () => {
            const { log, lines, clean } = agentLog();
            const { session } = use({ backgroundHandoffMs: 300, agentEnv: { ...cancelling, FAKE_ACP_LOG: log } }).start(
                'say started\nbackground terminal 150 short\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 0, 'the command to end');
            expect(await session.stopItem!('term-1')).toBe(false);
            expect(await session.stopItem!('nobody')).toBe(false);
            expect(lines()).toEqual([]);
            await untilDone(2);
            await ended;
            await session.close();
            clean();
        });

        test('stops a background task alone the same way, with `tool_call/cancel` for the call that stands for it: the call ends cancelled, the list loses it, and no report is owed', async () => {
            const { log, lines, clean } = agentLog();
            const { session } = use({
                backgroundHandoffMs: 200,
                backgroundReportMs: 6000,
                agentEnv: { ...cancelling, FAKE_ACP_LOG: log },
            }).start('say started\nbackground workflow 8000 verify\nreport say reported');
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 1, 'the task to be listed');
            expect(backgrounds(events).at(-1)).toEqual([
                { id: 'wf-1', kind: 'task', title: 'Workflow: verify', canStopAlone: true },
            ]);

            const stopped = Date.now();

            expect(await session.stopItem!('wf-1')).toBe(true);
            await ended;
            await session.close();

            expect(lines()).toEqual(['tool-call-cancel wf-1']);
            expect(backgrounds(events).at(-1)).toEqual([]);
            expect(events.filter(event => event.type === 'tool' && event.toolCallId === 'wf-1').at(-1)).toMatchObject({
                state: 'error',
            });
            expect(turns(events)).toEqual(['started', 'done:started']);
            expect(Date.now() - stopped).toBeLessThan(3000);
            clean();
        });

        test('a task whose call did not say it can be cancelled is not asked about', async () => {
            const { log, lines, clean } = agentLog();
            const { session } = use({ backgroundHandoffMs: 300, agentEnv: { FAKE_ACP_LOG: log } }).start(
                'say started\nbackground workflow 600 verify\nreport say reported'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 1, 'the task to be listed');
            expect(backgrounds(events).at(-1)).toEqual([{ id: 'wf-1', kind: 'task', title: 'Workflow: verify' }]);
            expect(await session.stopItem!('wf-1')).toBe(false);
            expect(lines()).toEqual([]);
            await untilDone(2);
            await ended;
            await session.close();
            clean();
        });

        test('answers false once the session is over', async () => {
            const { session } = use({ agentEnv: cancelling }).start('say plain');

            await collect(session);
            await session.close();
            expect(await session.stopItem!('term-1')).toBe(false);
        });
    });

    describe('an agent that starts no turn to report work that ended', () => {
        test('does not wait for a report that never comes: it ends after the short guard, not the report wait', async () => {
            const { session } = use({
                wakesOnBackgroundEnd: true,
                backgroundHandoffMs: 100,
                backgroundReportMs: 6000,
            }).start('say started\nbackground terminal 100 sleep\nreport none');
            const started = Date.now();
            const { events, ended } = follow(session);

            await ended;
            await session.close();

            expect(turns(events)).toEqual(['started', 'done:started']);
            expect(Date.now() - started).toBeLessThan(3000);
            await until(() => !alive(pidOf(events)), 'the agent to stop');
        });

        test('is told by a prompt sent when the work ended: one `done` for its answer, with the session held for it while it is on its way', async () => {
            const { session } = use({
                wakesOnBackgroundEnd: true,
                backgroundHandoffMs: 150,
                backgroundReportMs: 6000,
            }).start('say started\nbackground terminal 200 sleep\nreport none');
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => backgrounds(events).at(-1)?.length === 0, 'the work to end');

            // What the runtime does on the empty list (`RunDriver`): hand the agent a note, from inside the guard.
            expect(await session.send!('Background command finished: sleep')).toBe(true);
            await untilDone(2);
            await ended;
            await session.close();

            expect(turns(events)).toEqual(['started', 'done:started', 'ok', 'done:ok']);
        });

        test('a prompt sent while idle is answered by the turn it begins, whether the agent echoes it before or after `running`', async () => {
            for (const echo of [{}, { FAKE_ACP_ECHO_LATE: '1' }] as Record<string, string>[]) {
                const guard = 600;
                const { session } = use({ backgroundHandoffMs: guard, agentEnv: echo }).start(
                    'say first\nbackground terminal 100 sleep\nreport say reported'
                );
                const { events, ended, until: untilDone } = follow(session);

                await untilDone(2);
                await until(() => backgrounds(events).at(-1)?.length === 0, 'the work to end');

                const sentAt = Date.now();

                expect(await session.send!('say answer')).toBe(true);
                await untilDone(3);

                // The turn that the prompt began is its own: its `done` came when it ended, not a guard later (the guard is 600 ms).
                expect(Date.now() - sentAt).toBeLessThan(guard);
                await ended;
                await session.close();
                expect(turns(events).slice(-2)).toEqual(['answer', 'done:answer']);
            }
        });
    });

    describe('send', () => {
        test('a prompt sent while the work runs is taken at once and answered by one `done`, and the work goes on', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground terminal 1000 long\nreport say all done'
            );
            const { events, ended, dones, until: untilDone } = follow(session);

            await untilDone(1);

            expect(await session.send!('say hello from the person')).toBe(true);
            await untilDone(2);
            expect(dones()[1]).toEqual({ type: 'done', result: 'hello from the person' });
            // The answer came while the work was open, and the list did not change for it.
            expect(backgrounds(events)).toHaveLength(1);
            expect(alive(pidOf(events))).toBe(true);

            await untilDone(3);
            await ended;
            await session.close();
            expect(turns(events)).toEqual([
                'started',
                'done:started',
                'hello from the person',
                'done:hello from the person',
                'all done',
                'done:all done',
            ]);
        });

        test('send does not wait for the iterator to be read, and a prompt sent before the first turn has ended is taken into it', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground terminal 300 x\nreport none'
            );
            const iterator = session[Symbol.asyncIterator]();
            const events: EngineEvent[] = [];

            // Read up to the first `done`, then leave the iterator alone: the agent talks, and nobody reads.
            for (let event = await iterator.next(); !event.done; event = await iterator.next()) {
                events.push(event.value);

                if (event.value.type === 'done') {
                    break;
                }
            }

            const accepted = await Promise.race([
                session.send!('say unread').then(taken => ({ taken })),
                Bun.sleep(3000).then(() => 'hung' as const),
            ]);

            expect(accepted).toEqual({ taken: true });
            await session.close();
        });

        test('a prompt sent during a report turn that the agent holds until the turn ends is answered by one `done` for the report and the prompt together', async () => {
            const log = join(mkdtempSync(join(tmpdir(), 'clowdy-send-')), 'requests');
            const { session } = use({
                backgroundHandoffMs: 300,
                agentEnv: { FAKE_ACP_QUEUE: '1', FAKE_ACP_LOG: log },
            }).start('say started\nbackground terminal 100 sleep\nreport say reporting\nreport sleep 500');
            const { events, ended, dones, until: untilDone } = follow(session);

            await until(() => textOf(events).includes('reporting'), 'the report turn');

            const taken = session.send!('say answered');

            await untilDone(2);

            // The agent answered the prompt after the report turn ended: the `done` of the report waited for it.
            expect(await taken).toBe(true);
            expect(readFileSync(log, 'utf8')).toContain('queued say answered');
            expect(dones()).toEqual([
                { type: 'done', result: 'started' },
                { type: 'done', result: 'answered' },
            ]);
            expect(turns(events)).toEqual(['started', 'done:started', 'reporting', 'answered', 'done:answered']);

            await ended;
            await session.close();
            // Nothing was owed after it: the session ended with the guard, and said no `done` more.
            expect(dones()).toHaveLength(2);
            rmSync(dirname(log), { recursive: true, force: true });
        });

        test("a prompt the agent inserts into a report turn is answered by that turn's `done`, which waits the guard for the turn the agent may give the prompt", async () => {
            const { session } = use({ backgroundHandoffMs: 250 }).start(
                'say started\nbackground terminal 100 sleep\nreport say reporting\nreport sleep 500'
            );
            const { events, ended, dones, until: untilDone } = follow(session);

            await until(() => textOf(events).includes('reporting'), 'the report turn');
            expect(await session.send!('say inserted')).toBe(true);
            await untilDone(2);
            await ended;
            await session.close();

            // The agent folded the prompt into the turn it was in: that turn's `idle` was the answer, and one `done` says so.
            expect(dones()).toHaveLength(2);
            expect(turns(events)).toEqual(['started', 'done:started', 'reporting', 'inserted', 'done:inserted']);
        });

        test("a prompt Claude's adapter queues behind a report turn comes back as two turns, and they are one `done`: their usage is one, and the answer is not written twice", async () => {
            const { session } = use({ backgroundHandoffMs: 800 }).start(
                'say started\nbackground terminal 100 sleep\nreport say reporting\nreport sleep 400\nreport usage 100 20 0\nreport twice\ngap 60'
            );
            const { events, ended, dones, until: untilDone } = follow(session);

            await until(() => textOf(events).includes('reporting'), 'the report turn');
            expect(await session.send!('say inserted')).toBe(true);
            await untilDone(2);

            const started = Date.now();

            await ended;
            await session.close();

            // The guard ran from the `done` only: the second turn began within it, so the first `idle` was no end.
            expect(Date.now() - started).toBeGreaterThanOrEqual(700);
            expect(dones()).toEqual([
                { type: 'done', result: 'started' },
                { type: 'done', result: 'inserted' },
            ]);
            expect(turns(events)).toEqual(['started', 'done:started', 'reporting', 'inserted', 'done:inserted']);
            expect(events.filter(event => event.type === 'usage')).toEqual([
                { type: 'usage', model: 'fast', inputTokens: 100, outputTokens: 20, costUsd: 0 },
            ]);
        });

        test('the usage of the turns that one `done` ends is summed into one reading', async () => {
            const { session } = use({ backgroundHandoffMs: 300, agentEnv: { FAKE_ACP_QUEUE: '1' } }).start(
                'say started\nbackground terminal 100 sleep\nreport say reporting\nreport usage 30 4 0\nreport sleep 600'
            );
            const { events, ended, dones, until: untilDone } = follow(session);

            await until(() => textOf(events).includes('reporting'), 'the report turn');
            expect(await session.send!('say answered\nusage 5 1 0')).toBe(true);
            await untilDone(2);
            await ended;
            await session.close();

            expect(dones()).toHaveLength(2);
            expect(events.filter(event => event.type === 'usage')).toEqual([
                { type: 'usage', model: 'fast', inputTokens: 35, outputTokens: 5, costUsd: 0 },
            ]);
        });

        test("a prompt the agent holds behind a turn and then refuses leaves that turn's `done` to be said, and the prompt owes none", async () => {
            const { session } = use({ backgroundHandoffMs: 300, agentEnv: { FAKE_ACP_QUEUE: 'refuse' } }).start(
                'say started\nbackground terminal 100 sleep\nreport say reporting\nreport sleep 600'
            );
            const { events, ended, dones, until: untilDone } = follow(session);

            await until(() => textOf(events).includes('reporting'), 'the report turn');

            const taken = await session.send!('say refused');

            await untilDone(2);
            await ended;
            await session.close();

            expect(taken).toBe(false);
            expect(dones()).toEqual([
                { type: 'done', result: 'started' },
                { type: 'done', result: 'reporting' },
            ]);
            expect(turns(events)).toEqual(['started', 'done:started', 'reporting', 'done:reporting']);
        });

        test('a prompt on its way keeps the guard from ending the session, and its answer is read', async () => {
            const { session } = use({ backgroundHandoffMs: 150, agentEnv: { FAKE_ACP_SLOW: '500' } }).start(
                'say started'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            // Nothing is open and the guard runs; the agent takes longer to answer than the guard lasts.
            expect(await session.send!('say answered')).toBe(true);
            await untilDone(2);
            await ended;
            await session.close();

            expect(turns(events)).toEqual(['started', 'done:started', 'answered', 'done:answered']);
        });

        test('send says false when the session is over: closed, ended by the guard, or cancelled', async () => {
            const closed = use({ backgroundHandoffMs: 300 }).start('say started\nbackground terminal 5000 x');
            const reading = follow(closed.session);

            await reading.until(1);
            await closed.session.close();
            expect(await closed.session.send!('say late')).toBe(false);
            await reading.ended;
            current?.stop();

            const guarded = use({ backgroundHandoffMs: 100 }).start('say started');
            const guard = follow(guarded.session);

            await guard.ended;
            expect(await guarded.session.send!('say late')).toBe(false);
            await guarded.session.close();
            current?.stop();

            const cancelled = use({ backgroundHandoffMs: 300 }).start('say started\nbackground terminal 5000 x');
            const cancelling = follow(cancelled.session);

            await cancelling.until(1);
            cancelled.abort.abort();
            expect(await cancelled.session.send!('say late')).toBe(false);
            await cancelling.ended;
            await cancelled.session.close();
        });

        test('a send the agent never echoes is answered all the same, by one `done`', async () => {
            const { session } = use({ backgroundHandoffMs: 200, agentEnv: { FAKE_ACP_NOECHO: '1' } }).start(
                'say started\nbackground terminal 800 x\nreport none'
            );
            const { events, ended, dones, until: untilDone } = follow(session);

            await untilDone(1);
            expect(await session.send!('say hello')).toBe(true);
            await untilDone(2);
            await ended;
            await session.close();

            expect(dones()).toEqual([
                { type: 'done', result: 'started' },
                { type: 'done', result: 'hello' },
            ]);
            expect(turns(events)).toEqual(['started', 'done:started', 'hello', 'done:hello']);
        });

        test('a prompt on its way when the run is cancelled settles false, and the held `done` is not waited for', async () => {
            const { session, abort } = use({ backgroundHandoffMs: 300, agentEnv: { FAKE_ACP_QUEUE: '1' } }).start(
                'say started\nbackground terminal 100 sleep\nreport say reporting\nreport sleep 3000'
            );
            const { events, ended } = follow(session);

            await until(() => textOf(events).includes('reporting'), 'the report turn');

            // The agent holds the prompt until the report turn ends, which is three seconds away.
            const taken = session.send!('say answered');

            await Bun.sleep(100);
            abort.abort();

            expect(await Promise.race([taken, Bun.sleep(3000).then(() => 'hung')])).toBe(false);
            await ended;
            await session.close();
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
            await until(() => !alive(pidOf(events)), 'the agent to stop');
        });

        test('a session that was never started takes no prompt', async () => {
            const { session } = use().start('say hi');

            expect(await session.send!('say early')).toBe(false);
            await session.close();
        });

        test('a prompt the agent refuses is not taken, owes no `done`, and the session goes on waiting for the work', async () => {
            const { session } = use({ backgroundHandoffMs: 200, agentEnv: { FAKE_ACP_REJECT: 'later' } }).start(
                'say started\nbackground terminal 600 x\nreport say reported'
            );
            const { events, ended, dones, until: untilDone } = follow(session);

            await untilDone(1);
            expect(await session.send!('say refused')).toBe(false);
            await untilDone(2);
            await ended;
            await session.close();

            expect(dones()).toHaveLength(2);
            expect(turns(events)).toEqual(['started', 'done:started', 'reported', 'done:reported']);
        });
    });

    describe('ending the wait', () => {
        test('cancelling the run while the session waits for work ends it at once, without an error, and leaves no process', async () => {
            const log = join(mkdtempSync(join(tmpdir(), 'clowdy-cancel-')), 'cancels');
            const { session, abort } = use({ backgroundHandoffMs: 300, agentEnv: { FAKE_ACP_LOG: log } }).start(
                'say started\nbackground terminal 30000 long'
            );
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);

            const pid = pidOf(events);
            const started = Date.now();

            abort.abort();
            await ended;
            await session.close();

            expect(Date.now() - started).toBeLessThan(4000);
            expect(types(events)).not.toContain('error');
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
            await until(() => !alive(pid), 'the agent to stop');
            // The agent heard of it before its input closed.
            expect(readFileSync(log, 'utf8')).toBe('cancel fake-1\n');
            rmSync(dirname(log), { recursive: true, force: true });
        });

        test('closing the session while it waits ends it, and a process that was killed meanwhile does not hold the close', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start('say started\nbackground terminal 30000 long');
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);

            const started = Date.now();

            await session.close();
            await ended;

            expect(Date.now() - started).toBeLessThan(4000);
            await until(() => !alive(pidOf(events)), 'the agent to stop');
        });

        test('the process leaving while work is open is the failure a process that leaves in a turn is', async () => {
            const { session } = use({ backgroundHandoffMs: 300 }).start(
                'say started\nbackground terminal 30000 long\ndie 200'
            );
            const { events, ended } = follow(session);

            await ended;
            await session.close();

            expect(events.at(-1)).toMatchObject({
                type: 'error',
                code: 'process_crashed',
                message: expect.stringContaining('boom: the fake agent was told to die'),
            });
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
        });

        test('the process leaving while a `done` is held back for the turn of a steer is a failure, and that `done` is not said', async () => {
            const { session } = use({ backgroundHandoffMs: 1500 }).start(
                'say started\nbackground terminal 100 sleep\nreport say reporting\nreport sleep 600\nreport twice\nreport gap 3000\nreport die 600'
            );
            const { events, ended, dones, until: untilDone } = follow(session);

            await untilDone(1);
            await until(() => textOf(events).includes('reporting'), 'the report turn');
            expect(await session.steer!('say inserted')).toBe(true);
            await ended;
            await session.close();

            expect(events.at(-1)).toMatchObject({
                type: 'error',
                code: 'process_crashed',
                message: expect.stringContaining('boom: the fake agent was told to die'),
            });
            expect(dones()).toHaveLength(1);
        });

        test('the process leaving after the last `done`, with nothing open, loses nothing and is no failure', async () => {
            const { session } = use({ backgroundHandoffMs: 2000 }).start('say plain\ndie 100');
            const { events, ended } = follow(session);

            await ended;
            await session.close();

            expect(types(events)).not.toContain('error');
            expect(events.at(-1)).toEqual({ type: 'done', result: 'plain' });
        });
    });

    describe('a steer that lands in a turn', () => {
        /** Starts `prompt`, steers `text` once the agent has said `after`, and reads on until the session ends. */
        async function steered(prompt: string, after: string, text: string, options?: Parameters<typeof rig>[0]) {
            const { session } = use(options).start(prompt);
            const { events, ended, until: untilDone } = follow(session);

            await until(() => textOf(events).includes(after), `the agent to say ${after}`);

            const taken = await session.steer!(text);

            await untilDone(1);
            await ended;
            await session.close();

            return { events, taken };
        }

        test("is answered by a turn of its own, whose usage is the turn's, and the answer it gives again is not written twice", async () => {
            const { events, taken } = await steered(
                'usage 100 20 0\nsay first\nsleep 200\nsay last\ntwice\ngap 60',
                'first',
                'say steered',
                { backgroundHandoffMs: 800 }
            );

            expect(taken).toBe(true);
            // One `done` ends the turn and the turn of the steer, and the answer that the second turn says again is not shown again.
            expect(turns(events)).toEqual(['first', 'steered', 'last', 'done:last']);
            expect(events.filter(event => event.type === 'usage')).toEqual([
                { type: 'usage', model: 'fast', inputTokens: 100, outputTokens: 20, costUsd: 0 },
            ]);
        });

        test('is answered by a turn of its own that says the answer again as a whole message, and that is not written twice either', async () => {
            const { events, taken } = await steered(
                'usage 100 20 0\nsay first\nsleep 200\nsay last\ntwice whole\ngap 60',
                'first',
                'say steered',
                { backgroundHandoffMs: 800 }
            );

            expect(taken).toBe(true);
            expect(turns(events)).toEqual(['first', 'steered', 'last', 'done:last']);
            expect(events.filter(event => event.type === 'usage')).toEqual([
                { type: 'usage', model: 'fast', inputTokens: 100, outputTokens: 20, costUsd: 0 },
            ]);
        });

        test('is answered by one `done` when the agent folded it into the turn it landed in and no second turn comes', async () => {
            const started = Date.now();
            const { events, taken } = await steered(
                'usage 100 20 0\nsay first\nsleep 200\nsay last',
                'first',
                'say steered',
                { backgroundHandoffMs: 300 }
            );

            expect(taken).toBe(true);
            expect(turns(events)).toEqual(['first', 'steered', 'last', 'done:last']);
            expect(events.filter(event => event.type === 'usage')).toEqual([
                { type: 'usage', model: 'fast', inputTokens: 100, outputTokens: 20, costUsd: 0 },
            ]);
            // The `done` waited the guard for the turn that never came.
            expect(Date.now() - started).toBeGreaterThanOrEqual(500);
        });

        test('is no end of the turn at the first `idle`: the `done` comes after the second turn has begun and ended', async () => {
            const { session } = use({ backgroundHandoffMs: 800 }).start(
                'say first\nsleep 200\nsay last\ntwice\ngap 300'
            );
            const iterator = session[Symbol.asyncIterator]();
            const events: EngineEvent[] = [];
            let steer: Promise<boolean> | undefined;
            let lastAt = 0;

            for (let event = await iterator.next(); !event.done; event = await iterator.next()) {
                events.push(event.value);

                if (!steer && textOf(events).includes('first')) {
                    steer = session.steer!('say steered');
                }

                if (!lastAt && textOf(events).endsWith('last')) {
                    lastAt = Date.now();
                }

                if (event.value.type === 'done') {
                    break;
                }
            }

            const doneAt = Date.now();

            await session.close();
            expect(await steer).toBe(true);
            // The agent said `idle` right after `last`, and `running` again 300 ms on: the `done` was not said at the first `idle`.
            expect(doneAt - lastAt).toBeGreaterThanOrEqual(250);
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
        });

        test('does not make a message that is said twice with no steer between its turns a repeat', async () => {
            const { session } = use().start('say same\nsay same');
            const events = await collect(session);

            await session.close();
            expect(textOf(events)).toBe('samesame');
        });

        test("a steer that comes after the turn is refused, and is the runtime's to send again", async () => {
            const { session } = use({ backgroundHandoffMs: 100 }).start('say first');
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(1);
            expect(await session.steer!('say late')).toBe(false);
            await ended;
            await session.close();
            expect(textOf(events)).toBe('first');
        });
    });

    describe('steering through the extension', () => {
        /** A turn of two lines the agent says slowly, with the steer sent once it has said the first. */
        async function steeredWith(env: Record<string, string>, canSteer?: boolean) {
            const { log, lines, clean } = agentLog();
            const { session } = use({ agentEnv: { ...env, FAKE_ACP_LOG: log } }).start(
                'say first\nsleep 300\nsay last'
            );
            const { events, ended, until: untilDone } = follow(session);

            await until(() => textOf(events).includes('first'), 'the agent to say first');

            const taken = await session.steer!('say steered');

            if (canSteer !== undefined) {
                expect(session.canSteer).toBe(canSteer);
            }

            await untilDone(1);
            await ended;
            await session.close();

            const result = { events, taken, lines: lines() };

            clean();

            return result;
        }

        test('an agent that advertises it is asked with `_session/steering`, and what it answers `injected` is part of the turn that runs: one `done`, no second turn', async () => {
            const { events, taken, lines } = await steeredWith({ FAKE_ACP_STEERING: '1', FAKE_ACP_QUEUE: '1' }, true);

            expect(taken).toBe(true);
            expect(lines).toEqual(['steering say steered']);
            // The steer's lines ran in the turn it landed in, after the line that was running, and the agent held no prompt for a turn of its own.
            expect(turns(events)).toEqual(['first', 'steered', 'last', 'done:last']);
            expect(types(events).filter(type => type === 'done')).toHaveLength(1);
        });

        test("it does not wait the guard for a turn that never comes: the `done` follows the turn's own `idle`", async () => {
            const started = Date.now();
            const { events } = await steeredWith({ FAKE_ACP_STEERING: '1', FAKE_ACP_QUEUE: '1' });

            expect(events.at(-1)).toEqual({ type: 'done', result: 'last' });
            // Turn: first, 300 ms, steered, last. A hold of a 400 ms guard would put the end past 700 ms.
            expect(Date.now() - started).toBeLessThan(1500);
        });

        test('an agent that does not advertise it is sent a plain prompt, which it inserts into the turn: the extension is never asked', async () => {
            const { events, taken, lines } = await steeredWith({}, true);

            expect(taken).toBe(true);
            expect(lines).toEqual(['steer say steered']);
            expect(turns(events).filter(told => told.startsWith('done:'))).toHaveLength(1);
            expect(textOf(events)).toContain('steered');
        });

        test("a steer after the turn is over is refused without a request, and with no turn running the agent's `promptRequired` is a refusal too", async () => {
            const { log, lines, clean } = agentLog();
            const { session } = use({
                backgroundHandoffMs: 100,
                agentEnv: { FAKE_ACP_STEERING: '1', FAKE_ACP_LOG: log },
            }).start('say first');
            const { ended, until: untilDone } = follow(session);

            await untilDone(1);
            expect(await session.steer!('say late')).toBe(false);
            expect(lines()).toEqual([]);
            await ended;
            await session.close();
            clean();
        });

        test("an agent that steers by the extension and holds a plain prompt does not need one: the held prompt is the runtime's, sent later", async () => {
            // The control: a plain prompt to an agent that queues it is not part of the turn, which is why the extension is used.
            const { log, lines, clean } = agentLog();
            const { session } = use({ agentEnv: { FAKE_ACP_QUEUE: '1', FAKE_ACP_LOG: log } }).start(
                'say first\nsleep 400\nsay last'
            );
            const { events, ended, until: untilDone } = follow(session);

            await until(() => textOf(events).includes('first'), 'the agent to say first');

            const steering = session.steer!('say steered');

            await untilDone(1);
            expect(lines()).toEqual(['queued say steered']);
            expect(await steering).toBe(false);
            await ended;
            await session.close();
            clean();
        });
    });

    describe('the chat title', () => {
        const named = { FAKE_ACP_TITLES: '1' };

        test('a session that ends after its work still keeps running for the name of a new session, and the process is not recorded again', async () => {
            const message = 'echo\nbackground terminal 100 sleep\nreport say reported\nlate 600 Dark mode toggle';
            const given: string[] = [];
            const title = { onTitle: (text: string) => given.push(text) > 0 && text !== message.replace(/\s+/g, ' ') };
            const { session } = use({ agentEnv: named, backgroundHandoffMs: 100 }).start(message, { title });
            const { events, ended, until: untilDone } = follow(session);

            await untilDone(2);
            await ended;

            const pid = pidOf(events);

            // The iterator ended with the work, and the agent runs on for its name; it was not told to the runtime again.
            await session.close();
            expect(alive(pid)).toBe(true);
            expect(types(events).filter(type => type === 'process')).toHaveLength(1);
            await until(() => given.includes('Dark mode toggle'), 'the name');
            await until(() => !alive(pid), 'the agent to stop');
        });

        test('a title that comes while the session waits for work is taken then', async () => {
            const given: string[] = [];
            const title = { onTitle: (text: string) => given.push(text) > 0 };
            const { session } = use({ agentEnv: named, backgroundHandoffMs: 100 }).start(
                'background terminal 500 sleep\nreport say reported\nlate 100 Named while waiting\nsay started',
                { title }
            );
            const { events, ended } = follow(session);

            await until(() => given.includes('Named while waiting'), 'the name');
            // The wait went on after the name came: the report is still to be read.
            expect(alive(pidOf(events))).toBe(true);
            await ended;
            await session.close();
            expect(turns(events)).toEqual(['started', 'done:started', 'reported', 'done:reported']);
        });
    });
});

describe('an ACP v1 session', () => {
    test('has no background work to wait for: it ends at its `done` and takes no prompt after it', async () => {
        const { session } = use().start('say plain');
        const events = await collect(session);

        expect(events.at(-1)).toEqual({ type: 'done', result: 'plain' });
        expect(await session.send!('say again')).toBe(false);
        await session.close();
    });

    test('cannot end one sub-agent alone: v1 has no such request', async () => {
        const { session } = use().start('say plain');

        await collect(session);
        expect(await session.stopItem!('agent-1')).toBe(false);
        await session.close();
    });
});
