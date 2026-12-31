import { describe, expect, it } from 'vitest';

import {
    accountLine,
    formatEnv,
    headlineWindow,
    isSignInRunning,
    isUsableProvider,
    parseEnv,
    providerAgents,
    scopedHotWindow,
    usageTone,
    weeklyMark,
    windowPercent,
} from './providerView';

import type { AgentInfo, AgentUsage, AgentUsageWindow } from '@clowdy/protocol';

const agent = (patch: Partial<AgentInfo> = {}): AgentInfo => ({
    id: 'claude',
    name: 'Claude Code',
    custom: false,
    enabled: true,
    status: 'ready',
    launch: 'x',
    ...patch,
});

describe('providerAgents', () => {
    it('keeps registered built-in and custom agents in daemon order', () => {
        const all = ['gemini', 'grok', 'mine', 'claude', 'codex'].map(id => agent({ id }));

        expect(providerAgents(all).map(item => item.id)).toEqual(['gemini', 'grok', 'mine', 'claude', 'codex']);
        expect(providerAgents([agent({ id: 'codex' })]).map(item => item.id)).toEqual(['codex']);
    });
});

const meter = (id: string, usedPercent: number, resetsAt?: number): AgentUsageWindow => ({
    id,
    label: id,
    usedPercent,
    resetsAt,
});
const usage = (windows: AgentUsageWindow[], state: AgentUsage['state'] = 'ok'): AgentUsage => ({
    state,
    windows,
    fetchedAt: 1,
});

describe('isUsableProvider', () => {
    it('is true for a provider that is switched on and installed, and false otherwise', () => {
        expect(isUsableProvider(agent())).toBe(true);
        expect(isUsableProvider(agent({ enabled: false, status: 'disabled' }))).toBe(false);
        expect(isUsableProvider(agent({ status: 'missing' }))).toBe(false);
        expect(isUsableProvider(agent({ status: 'needs-runtime' }))).toBe(false);
    });
});

describe('usageTone', () => {
    it('is normal below 80, warning from 80 and danger from 90', () => {
        expect(usageTone(0)).toBe('normal');
        expect(usageTone(79)).toBe('normal');
        expect(usageTone(80)).toBe('warning');
        expect(usageTone(89)).toBe('warning');
        expect(usageTone(90)).toBe('danger');
        expect(usageTone(100)).toBe('danger');
    });
});

describe('windowPercent', () => {
    it('rounds the percent and keeps it between 0 and 100', () => {
        expect(windowPercent(meter('a', 78.4))).toBe(78);
        expect(windowPercent(meter('a', 78.5))).toBe(79);
        expect(windowPercent(meter('a', 130))).toBe(100);
        expect(windowPercent(meter('a', -3))).toBe(0);
    });

    it('takes what is not a number for no usage, so a bar and a badge never show NaN', () => {
        expect(windowPercent(meter('a', Number.NaN))).toBe(0);
        expect(windowPercent(meter('a', Number.POSITIVE_INFINITY))).toBe(100);
        expect(windowPercent(meter('a', Number.NEGATIVE_INFINITY))).toBe(0);
    });
});

describe('headlineWindow', () => {
    it('uses explicit kinds for a new provider even when its ids resemble legacy conventions', () => {
        const custom = agent({
            id: 'new-agent',
            custom: true,
            usage: usage([
                { ...meter('on-demand', 5), kind: 'quota' },
                { ...meter('other:window', 70), kind: 'quota' },
                { ...meter('new-agent:model', 95), kind: 'scoped' },
                { ...meter('extra', 99), kind: 'spend' },
            ]),
        });

        expect([headlineWindow(custom)?.id, weeklyMark(custom)?.id, scopedHotWindow(custom)?.id]).toEqual([
            'on-demand',
            'other:window',
            'new-agent:model',
        ]);
    });

    it('is the first window of the plan, the nearest limit, whatever its percent', () => {
        expect(
            headlineWindow(agent({ usage: usage([meter('session', 0), meter('weekly', 78), meter('other', 20)]) }))?.id
        ).toBe('session');
        expect(headlineWindow(agent({ usage: usage([meter('session', 8), meter('weekly', 78)]) }))?.id).toBe('session');
        expect(headlineWindow(agent({ usage: usage([meter('session', Number.NaN), meter('weekly', 12)]) }))?.id).toBe(
            'session'
        );
    });

    it('picks the closest plan limit even when a longer window comes first in the list', () => {
        const antigravity = agent({
            id: 'antigravity',
            usage: usage([meter('weekly', 1, 7 * 24 * 60_000), meter('five-hour', 2, 5 * 60_000)]),
        });

        expect(headlineWindow(antigravity)?.id).toBe('five-hour');
        expect(
            weeklyMark(
                agent({
                    id: 'antigravity',
                    usage: usage([meter('weekly', 75, 7 * 24 * 60_000), meter('five-hour', 2, 5 * 60_000)]),
                    signIn: { status: 'signed-in', checkedAt: 1 },
                })
            )?.id
        ).toBe('weekly');

        // Without durations or known ids, the earliest reset time wins.
        expect(
            headlineWindow(
                agent({
                    usage: usage([meter('longer-reset', 5, 5_000), meter('sooner-reset', 1, 1_000)]),
                })
            )?.id
        ).toBe('sooner-reset');
    });

    it('leaves out a scoped window, whatever its place and its percent', () => {
        expect(
            headlineWindow(
                agent({ usage: usage([meter('weekly:fable', 95), meter('session', 8), meter('weekly', 20)]) })
            )?.id
        ).toBe('session');
        expect(headlineWindow(agent({ usage: usage([meter('weekly:fable', 95)]) }))).toBeUndefined();
        expect(headlineWindow(agent({ usage: usage([meter('weekly:fable', 99)]) }))).toBeUndefined();
    });

    it("prefers a quota of the plan to spend: Grok Build's pay-as-you-go window is not the headline while its plan window is there, wherever it is listed", () => {
        const plan = meter('plan', 5);
        const payAsYouGo = { ...meter('pay-as-you-go', 80), kind: 'spend' as const };

        expect(headlineWindow(agent({ id: 'grok', usage: usage([plan, payAsYouGo]) }))?.id).toBe('plan');
        expect(headlineWindow(agent({ id: 'grok', usage: usage([payAsYouGo, plan]) }))?.id).toBe('plan');
        // Spend is a figure of the popover; when it is all there is, the badge shows it rather than nothing.
        expect(headlineWindow(agent({ id: 'grok', usage: usage([payAsYouGo]) }))?.id).toBe('pay-as-you-go');
        // A scoped window is still left out, and does not stand in for the plan either.
        expect(headlineWindow(agent({ id: 'grok', usage: usage([meter('model:x', 99)]) }))).toBeUndefined();
    });

    it("takes the windows of Codex's main limit for primary ones, and leaves out the limit of a single model", () => {
        const codex = agent({
            id: 'codex',
            usage: usage([meter('codex:primary', 3), meter('codex:secondary', 18), meter('spark:secondary', 40)]),
        });

        // The ids the daemon really gives Codex's windows all carry a `:`, so a rule on the colon alone would leave it without a headline.
        expect(headlineWindow(codex)?.id).toBe('codex:primary');
        expect(headlineWindow(agent({ id: 'codex', usage: usage([meter('spark:secondary', 40)]) }))).toBeUndefined();
        expect(
            headlineWindow(agent({ id: 'claude', usage: usage([meter('codex:primary', 90), meter('session', 5)]) }))?.id
        ).toBe('session');
    });

    it('is nothing without a measurement: no usage, unavailable, an error that kept no windows, or signed out', () => {
        const windows = [meter('session', 50)];

        expect(headlineWindow(agent())).toBeUndefined();
        expect(headlineWindow(agent({ usage: usage(windows, 'unavailable') }))).toBeUndefined();
        expect(headlineWindow(agent({ usage: usage([], 'error') }))).toBeUndefined();
        // A failed read keeps the last measurement, and that is what the badge shows.
        expect(headlineWindow(agent({ usage: usage(windows, 'error') }))?.id).toBe('session');
        expect(headlineWindow(agent({ usage: usage([]) }))).toBeUndefined();
        expect(
            headlineWindow(agent({ usage: usage(windows), signIn: { status: 'signed-out', checkedAt: 1 } }))
        ).toBeUndefined();
        expect(
            headlineWindow(agent({ usage: usage(windows), signIn: { status: 'signed-in', checkedAt: 1 } }))?.id
        ).toBe('session');
    });
});

describe('weeklyMark', () => {
    const claude = (windows: AgentUsageWindow[]) =>
        agent({ usage: usage(windows), signIn: { status: 'signed-in', checkedAt: 1 } });

    it('is the second plan window from 60% used, once it is ahead of the nearest one', () => {
        expect(weeklyMark(claude([meter('session', 8), meter('weekly', 78)]))?.id).toBe('weekly');
        expect(weeklyMark(claude([meter('session', 8), meter('weekly', 60)]))?.id).toBe('weekly');
        expect(
            weeklyMark(
                agent({
                    id: 'codex',
                    usage: usage([meter('codex:primary', 12), meter('codex:secondary', 60)]),
                    signIn: { status: 'signed-in', checkedAt: 1 },
                })
            )?.id
        ).toBe('codex:secondary');
    });

    it('stays off while the week is quiet, behind the session, or the only window', () => {
        expect(weeklyMark(claude([meter('session', 8), meter('weekly', 59)]))).toBeUndefined();
        expect(weeklyMark(claude([meter('session', 60), meter('weekly', 60)]))).toBeUndefined();
        expect(weeklyMark(claude([meter('session', 80), meter('weekly', 70)]))).toBeUndefined();
        expect(weeklyMark(claude([meter('weekly', 90)]))).toBeUndefined();
        expect(
            weeklyMark(claude([meter('session', 8), { ...meter('pay-as-you-go', 90), kind: 'spend' }]))
        ).toBeUndefined();
    });

    it('leaves out a scoped window, and keeps the last week when a later read failed', () => {
        expect(weeklyMark(claude([meter('session', 8), meter('weekly:fable', 99)]))).toBeUndefined();
        expect(weeklyMark(agent({ usage: usage([], 'error') }))).toBeUndefined();
        expect(weeklyMark(agent({ usage: usage([meter('session', 8), meter('weekly', 80)], 'error') }))?.id).toBe(
            'weekly'
        );
        expect(
            weeklyMark(
                agent({
                    usage: usage([meter('session', 8), meter('weekly', 80)]),
                    signIn: { status: 'signed-out', checkedAt: 1 },
                })
            )
        ).toBeUndefined();
    });
});

describe('scopedHotWindow', () => {
    const claude = (windows: AgentUsageWindow[]) =>
        agent({ usage: usage(windows), signIn: { status: 'signed-in', checkedAt: 1 } });

    it('is the fullest model limit at 90% or more, while the plan is not there yet', () => {
        expect(scopedHotWindow(claude([meter('session', 8), meter('weekly', 78), meter('weekly:fable', 99)]))?.id).toBe(
            'weekly:fable'
        );
        expect(scopedHotWindow(claude([meter('weekly:fable', 99)]))?.id).toBe('weekly:fable');
        expect(
            scopedHotWindow(
                agent({
                    id: 'codex',
                    usage: usage([meter('codex:primary', 12), meter('spark:secondary', 99)]),
                    signIn: { status: 'signed-in', checkedAt: 1 },
                })
            )?.id
        ).toBe('spark:secondary');
        expect(scopedHotWindow(claude([meter('weekly:fable', 92), meter('weekly:opus', 99)]))?.id).toBe('weekly:opus');
    });

    it('stays off when a plan window is already at the danger tone, or the model limit is not', () => {
        expect(
            scopedHotWindow(claude([meter('session', 8), meter('weekly', 90), meter('weekly:fable', 99)]))
        ).toBeUndefined();
        expect(scopedHotWindow(claude([meter('session', 90), meter('weekly:fable', 99)]))).toBeUndefined();
        expect(scopedHotWindow(claude([meter('session', 8), meter('weekly:fable', 89)]))).toBeUndefined();
        expect(
            scopedHotWindow(claude([meter('session', 8), { ...meter('pay-as-you-go', 99), kind: 'spend' }]))
        ).toBeUndefined();
    });
});

describe('accountLine', () => {
    it('shows the e-mail and the plan of who is signed in', () => {
        const line = accountLine(
            agent({ signIn: { status: 'signed-in', checkedAt: 1, account: { email: 'me@x.dev', plan: 'Max' } } })
        );

        expect(line).toMatchObject({ text: 'Signed in as me@x.dev', plan: 'Max' });
    });

    it('falls back to the name, then to how it is signed in', () => {
        expect(
            accountLine(agent({ signIn: { status: 'signed-in', checkedAt: 1, account: { name: 'Dev' } } })).text
        ).toBe('Signed in as Dev');
        expect(
            accountLine(agent({ signIn: { status: 'signed-in', checkedAt: 1, account: { method: 'api-key' } } })).text
        ).toBe('Signed in with an API key');
        expect(accountLine(agent({ signIn: { status: 'signed-in', checkedAt: 1 } })).text).toBe('Signed in');
    });

    it('says so when nobody is signed in, and when it has not asked yet', () => {
        expect(accountLine(agent({ signIn: { status: 'signed-out', checkedAt: 1 } }))).toMatchObject({
            text: 'Not signed in',
            tone: 'warning',
        });
        expect(accountLine(agent())).toMatchObject({ text: 'Sign-in status unavailable', tone: 'muted' });
        expect(
            accountLine(agent({ signIn: { status: 'unknown', checkedAt: 1, detail: 'The program did not answer' } }))
        ).toMatchObject({ text: 'Could not tell who is signed in', detail: 'The program did not answer' });
    });

    it("puts a missing program or runtime before anything else, with the daemon's hint", () => {
        expect(accountLine(agent({ status: 'missing', detail: 'Install it' }))).toMatchObject({
            text: 'Not installed',
            tone: 'muted',
            detail: 'Install it',
        });
        expect(accountLine(agent({ status: 'missing', canInstall: true }))).toMatchObject({
            text: 'Not installed, turn on to install',
            tone: 'muted',
        });
        expect(accountLine(agent({ status: 'missing', overrides: { path: '/missing/bin' } }))).toMatchObject({
            text: 'Program not found',
            tone: 'warning',
        });
        expect(accountLine(agent({ status: 'needs-runtime', detail: 'Install Bun' }))).toMatchObject({
            text: 'Needs Bun to start',
            detail: 'Install Bun',
        });
    });

    it('keeps showing the account of an agent that is turned off, and says it is off when there is none', () => {
        expect(
            accountLine(
                agent({
                    enabled: false,
                    status: 'disabled',
                    signIn: { status: 'signed-in', checkedAt: 1, account: { email: 'me@x.dev' } },
                })
            ).text
        ).toBe('Signed in as me@x.dev');
        expect(accountLine(agent({ enabled: false, status: 'disabled' })).text).toBe('Turned off in Clowdy');
    });
});

describe('isSignInRunning', () => {
    it('is true while the daemon waits for the person, and false before, after and without one', () => {
        expect(isSignInRunning({ step: 'starting', startedAt: 1 })).toBe(true);
        expect(isSignInRunning({ step: 'waiting', startedAt: 1 })).toBe(true);
        expect(isSignInRunning({ step: 'done', startedAt: 1 })).toBe(false);
        expect(isSignInRunning({ step: 'failed', startedAt: 1 })).toBe(false);
        expect(isSignInRunning(undefined)).toBe(false);
    });
});

describe('the environment editor', () => {
    it('reads KEY=VALUE lines, skipping blanks and comments, and keeps an equals sign in a value', () => {
        expect(parseEnv('A=1\n\n# note\r\nB = two words\nURL=https://x.dev/?a=b')).toEqual({
            ok: true,
            env: { A: '1', B: 'two words', URL: 'https://x.dev/?a=b' },
        });
        expect(parseEnv('EMPTY=')).toEqual({ ok: true, env: { EMPTY: '' } });
        expect(parseEnv('')).toEqual({ ok: true, env: {} });
    });

    it('names the first line that is not a variable', () => {
        expect(parseEnv('A=1\nnonsense\nB=2')).toEqual({ ok: false, message: 'Line 2 is not KEY=VALUE' });
        expect(parseEnv('1BAD=x')).toEqual({ ok: false, message: 'Line 1 is not KEY=VALUE' });
        expect(parseEnv('=x')).toEqual({ ok: false, message: 'Line 1 is not KEY=VALUE' });
    });

    it('writes the variables back one per line in key order, so reading them gives the same set', () => {
        const env = { Z: '1', A: 'x y' };

        expect(formatEnv(env)).toBe('A=x y\nZ=1');
        expect(parseEnv(formatEnv(env))).toEqual({ ok: true, env });
    });
});
