import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readPullRequestAttribution, writePullRequestAttribution } from '../src/db/appSettings';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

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
                message: 'Pull request attribution preferences conflict; resolve this in Source Control settings',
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
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    try {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'First' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'first turn');
        writePullRequestAttribution(h.store.db, false);
        h.ok('chat.send', { chatId: chat.id, text: 'Create a PR' });
        await waitFor(() => engine.turns.length === 2 && h.run(runId).status === 'succeeded', 'resumed turn');
        expect(engine.turns[1].resumeSessionId).toBe('session');
        expect(engine.turns[1].prompt).toContain('clowdy git pr-attribution');
        expect(answers).toEqual([{ enabled: true }, { enabled: false }]);
    } finally {
        await h.stop();
        cleanTempDirs();
    }
});
