import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readPullRequestAttribution, writePullRequestAttribution } from '../src/db/appSettings';
import {
    COMMIT_ATTRIBUTION,
    PROVIDER_ATTRIBUTION_OFF,
    PROVIDER_ATTRIBUTION_ON,
    PULL_REQUEST_ATTRIBUTION,
    PULL_REQUEST_ATTRIBUTION_TURN,
} from '../src/runs/prompts';
import { cleanTempDirs, latch, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'clowdy-attribution-'));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('the shared preference defaults on, persists changes and does not replace a choice during migration', () => {
    const path = join(dir, 'settings.db');
    const db = new Database(path);
    db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    expect(readPullRequestAttribution(db)).toBe(true);
    expect(writePullRequestAttribution(db, false, true)).toBe(false);
    db.close();

    const reopened = new Database(path);
    expect(readPullRequestAttribution(reopened)).toBe(false);
    expect(writePullRequestAttribution(reopened, true, true)).toBe(false);
    expect(writePullRequestAttribution(reopened, true)).toBe(true);
    reopened.close();
});

test('a legacy opt-out conflicting with an explicit enabled choice blocks reads until resolved', () => {
    const db = new Database(':memory:');
    db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    writePullRequestAttribution(db, true);
    let thrown: unknown;
    try {
        writePullRequestAttribution(db, false, true);
    } catch (error) {
        thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'conflict' });
    expect(db.query("SELECT value FROM app_settings WHERE key = 'pullRequestAttribution'").get()).toEqual({
        value: 'true',
    });
    expect(db.query("SELECT value FROM app_settings WHERE key = 'pullRequestAttributionConflict'").get()).toEqual({
        value: 'true',
    });
    expect(() => readPullRequestAttribution(db)).toThrow();
    expect(writePullRequestAttribution(db, false)).toBe(false);
    expect(db.query("SELECT value FROM app_settings WHERE key = 'pullRequestAttributionConflict'").get()).toBeNull();
    db.close();
});

test('an unreadable attribution value is rejected', () => {
    const db = new Database(':memory:');
    db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.run("INSERT INTO app_settings (key, value) VALUES ('pullRequestAttribution', 'yes')");
    let thrown: unknown;
    try {
        const value = readPullRequestAttribution(db);
        thrown = value;
    } catch (error) {
        thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'invalid' });
    db.close();
});

test('a conflict is reported to the app instead of an internal failure', async () => {
    const h = await startHarness();
    try {
        const before = await h.fetch('/v1/pull-request-attribution');
        expect(before.status).toBe(200);
        expect(await before.json()).toEqual({ enabled: true });
        h.store.db
            .query("INSERT INTO app_settings (key, value) VALUES ('pullRequestAttributionConflict', 'true')")
            .run();
        const blocked = await h.fetch('/v1/pull-request-attribution');
        expect(blocked.status).toBe(409);
        expect(await blocked.json()).toMatchObject({
            ok: false,
            error: {
                code: 'conflict',
                message: 'PR attribution preferences conflict; resolve this in Source Control settings',
            },
        });
        const resolved = await h.fetch('/v1/pull-request-attribution', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: false }),
        });
        expect(resolved.status).toBe(200);
        expect(await resolved.json()).toEqual({ enabled: false });
    } finally {
        await h.stop();
        cleanTempDirs();
    }
});

test('a resumed chat is instructed to read the current preference and can read its changed value', async () => {
    const answers: unknown[] = [];
    const engine = new ScriptEngine(async function* (turn) {
        yield { type: 'session', sessionId: turn.options.resumeSessionId ?? 'session' };
        answers.push(yield* turn.call('git_pr_attribution', {}));
        yield { type: 'done', result: 'ok' };
    });
    const engines = scriptEngines(engine);
    engines.set('claude', engine);
    const h = await startHarness({}, { engines });
    try {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'claude' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'First' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'first turn');
        expect(engine.turns[0].prompt).toContain(PROVIDER_ATTRIBUTION_OFF);
        h.daemon.services.agents.update('claude', { settings: { gitAttribution: true } });
        writePullRequestAttribution(h.store.db, false);
        h.ok('chat.send', { chatId: chat.id, text: 'Create a PR' });
        await waitFor(() => engine.turns.length === 2 && h.run(runId).status === 'succeeded', 'resumed turn');
        expect(engine.turns[1].resumeSessionId).toBe('session');
        expect(engine.turns[1].prompt).toContain('clowdy git pr-attribution');
        expect(engine.turns[1].prompt).toContain(PROVIDER_ATTRIBUTION_ON);
        expect(engine.turns[1].prompt).not.toContain(PROVIDER_ATTRIBUTION_OFF);
        expect(h.daemon.services.agents.setting('copilot', 'gitAttribution')).toBe(false);
        expect(answers).toEqual([{ enabled: true }, { enabled: false }]);
    } finally {
        await h.stop();
        cleanTempDirs();
    }
});

test('the turn instruction covers commits and pull requests with one setting, in few words', () => {
    expect(COMMIT_ATTRIBUTION).toBe('Co-Authored-By: Clowdy <noreply@clowdy.app>');
    // Where the setting is read, and that its current value counts.
    expect(PULL_REQUEST_ATTRIBUTION_TURN).toContain('Before creating any commit or pull request');
    expect(PULL_REQUEST_ATTRIBUTION_TURN).toContain('`clowdy git pr-attribution`');
    expect(PULL_REQUEST_ATTRIBUTION_TURN).toContain('`"$CLOWDY_CLI" git pr-attribution`');
    // The two marks, once each, from the constants the daemon's own commits and pull requests use.
    expect(PULL_REQUEST_ATTRIBUTION_TURN).toContain(
        `end each commit message with the trailer \`${COMMIT_ATTRIBUTION}\` once`
    );
    expect(PULL_REQUEST_ATTRIBUTION_TURN).toContain(`the PR body with \`${PULL_REQUEST_ATTRIBUTION}\` once`);
    expect(PULL_REQUEST_ATTRIBUTION_TURN).toContain('when disabled, omit both');
    // What the user says wins, an unreadable setting is not assumed, and a delegated agent is told.
    expect(PULL_REQUEST_ATTRIBUTION_TURN).toContain('explicit instructions for that commit or PR take precedence');
    expect(PULL_REQUEST_ATTRIBUTION_TURN).toContain('If the setting cannot be read, do not assume it is enabled');
    expect(PULL_REQUEST_ATTRIBUTION_TURN).toContain(
        'Pass this instruction to delegated agents creating commits or PRs'
    );
    // Every turn pays for it: a budget, so a longer one is a choice.
    expect(PULL_REQUEST_ATTRIBUTION_TURN.length).toBeLessThan(620);
});

test('a turn that is started again from its stored prompt carries the instruction once', async () => {
    const release = latch();
    const engine = new ScriptEngine(async function* (turn) {
        if (turn.number > 1) {
            yield { type: 'done', result: 'ok' };

            return;
        }

        // The limit comes before a session exists, so the retry starts from the prompt that was sent.
        yield { type: 'limit', status: 'rejected', resetsAt: Date.now() + 300 };
        await turn.hold(release);
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    try {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Commit the work' });

        await waitFor(() => engine.turns.length === 2 && h.run(runId).status === 'succeeded', 'the retried turn', 8000);
        // The first turn's message, with the instruction at its end; the second is that same message, not a second copy of the instruction after it.
        expect(engine.turns[0].prompt).toContain('Commit the work');
        expect(engine.turns[0].prompt.endsWith(`\n\n${PULL_REQUEST_ATTRIBUTION_TURN}`)).toBe(true);
        expect(engine.turns[1].prompt).toBe(engine.turns[0].prompt);
        expect(engine.turns[1].prompt.split(PROVIDER_ATTRIBUTION_OFF)).toHaveLength(2);
        expect(engine.turns[1].prompt.split(COMMIT_ATTRIBUTION)).toHaveLength(2);
    } finally {
        release.release();
        await h.stop();
        cleanTempDirs();
    }
});
