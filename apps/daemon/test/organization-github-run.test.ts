import { afterAll, afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { cloudAutomations } from './automation-cloud-fixture';
import { cleanup, closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, REAL_GIT, tempDir } from './helpers';
import { organizationDevice, SECRET } from './organization-github-fixture';

import type { OrganizationDevice } from './organization-github-fixture';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

/** Writes down the arguments and the environment of every git that is started from here on. */
function recordGit(): string {
    const dir = tempDir('recorded-git');
    const file = join(dir, 'git.log');
    writeFileSync(join(dir, 'git'), `#!/bin/sh\n{ printf '%s\\n' "$@"; env; } >> "${file}"\nexec "${REAL_GIT}" "$@"\n`);
    chmodSync(join(dir, 'git'), 0o755);
    const before = process.env.PATH;
    process.env.PATH = `${dir}${delimiter}${before}`;
    cleanup.push(() => void (process.env.PATH = before));
    return file;
}

/** Everything the daemon, Cloud and the repositories say aloud while `work` goes on. */
function listen() {
    const said: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        const before = console[level];
        console[level] = (...args: unknown[]) => void said.push(args.map(String).join(' '));
        cleanup.push(() => void (console[level] = before));
    }
    return said;
}

const filesWith = (dir: string, secret: string): string[] =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .map(name => join(dir, name))
        .filter(path => existsSync(path) && statSync(path).isFile() && readFileSync(path).includes(secret));

test('the agent of a run pushes, opens a pull request and the run says whose access it used, with no token anywhere', async () => {
    const gitLog = recordGit();
    const said = listen();
    const answers: string[] = [];
    const environments: string[] = [];
    let d: OrganizationDevice;
    d = await organizationDevice({
        here: false,
        script: async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            const { chatId } = d.h.store.db
                .query('SELECT c.id AS chatId FROM chats c JOIN workspaces w ON w.id=c.workspace_id WHERE w.path=?')
                .get(turn.options.cwd) as { chatId: string };
            const { sh, env } = await d.shell(chatId);
            environments.push(JSON.stringify(env));
            for (const line of [
                'echo done > work.txt && git add . && git commit -qm "Do the work"',
                'git push -u origin HEAD',
                'clowdy git pr-create --title "The work" --body "Checked"',
                'git config --list',
                'git remote -v',
            ]) {
                const answer = await sh(line);
                answers.push(`${line}\n${answer.stdout}${answer.stderr}`);
                if (answer.code !== 0) throw new Error(answers.at(-1));
            }
            yield* turn.call('automation_done', { result: 'Opened it' });
            yield { type: 'done' };
        },
    });
    const c = await cloudAutomations({ on: d });
    const automation = await c.create({
        flow: [{ agent: 'work', do: 'Do the work' }],
        work: { result: 'pull request' },
    });
    const run = await c.until((await c.start(automation.id)).id, ({ finishedAt }) => finishedAt !== undefined, 60_000);

    expect(run).toMatchObject({ state: 'succeeded', git: 'organization', result: 'Opened it' });
    expect(run.pullRequests).toMatchObject([{ url: 'https://github.com/acme/app/pull/1' }]);
    expect(d.organization.pulls).toMatchObject([{ title: 'The work', base: 'main' }]);
    expect(JSON.stringify(d.engine.turns.map(({ tools: _, signal: __, ...turn }: any) => turn))).toContain(
        'reached through the GitHub connection of the Organization'
    );

    // Tokens were made, GitHub was given them, and nobody else has seen one.
    expect(d.organization.tokens.size).toBeGreaterThan(3);
    expect(d.organization.alive()).toEqual([]);
    expect(readFileSync(gitLog, 'utf8')).toContain('push');
    for (const [where, text] of Object.entries({
        'the arguments and the environment of git': readFileSync(gitLog, 'utf8'),
        'the environment of the agent': environments.join('\n'),
        'what its commands answered': answers.join('\n'),
        'the log': said.join('\n'),
        'its prompts': JSON.stringify(d.engine.turns.map(({ tools: _, signal: __, ...turn }: any) => turn)),
    }))
        expect([where, text.includes(SECRET)]).toEqual([where, false]);
    expect(filesWith(d.h.config.dataDir, SECRET)).toEqual([]);
    expect(filesWith(d.h.config.workspacesDir, SECRET)).toEqual([]);
}, 90_000);

test('a run that may merge does it with the same connection', async () => {
    const answers: string[] = [];
    let d: OrganizationDevice;
    d = await organizationDevice({
        script: async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            const { chatId } = d.h.store.db
                .query('SELECT c.id AS chatId FROM chats c JOIN workspaces w ON w.id=c.workspace_id WHERE w.path=?')
                .get(turn.options.cwd) as { chatId: string };
            const { sh } = await d.shell(chatId);
            for (const line of [
                'echo done > work.txt && git add . && git commit -qm "Do the work" && git push -u origin HEAD',
                'clowdy git pr-create --title "The work" --body "Checked"',
                'clowdy git pr-merge https://github.com/acme/app/pull/1 --sha $(git rev-parse HEAD) --method merge',
            ])
                answers.push(JSON.stringify(await sh(line)));
            yield* turn.call('automation_done', { result: 'Merged it' });
            yield { type: 'done' };
        },
    });
    const c = await cloudAutomations({ on: d });
    const automation = await c.create({
        flow: [{ agent: 'work', do: 'Do the work' }],
        work: { result: 'merge' },
    });
    await c.until((await c.start(automation.id)).id, ({ finishedAt }) => finishedAt !== undefined, 60_000);
    expect([answers.at(-1), d.organization.pulls[0]?.merged]).toEqual([expect.stringContaining('"code":0'), true]);
}, 90_000);
