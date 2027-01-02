import { afterAll, afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { validateAutomationYaml } from '@clowdy/protocol';

import { APP_BOT, checksEvent, EVE } from '../../../packages/integrations/src/github/payloads';
import { closeFixtures } from './backend-workspace-fixture';
import { gitHubWalk } from './github-walk-fixture';
import { cleanTempDirs, git, waitFor } from './helpers';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

/** The ready automation, as the app and the automations skill have it. */
const reviewAPullRequest = () => {
    const examples = readFileSync(
        new URL('../../../packages/system-skills/skills/automations/references/examples.md', import.meta.url),
        'utf8'
    );
    const { document } = validateAutomationYaml(/```yaml\n(name: Review a PR\n[\s\S]*?)```/.exec(examples)![1]!);
    return { ...document!, where: { ...document!.where, device: 'Workspace', folder: 'app' } };
};

test('a pull request, its review, a tag that asks for a fix, the push, the reply and failed checks', async () => {
    const seen: { chat: string; prompt: string; head: string }[] = [];
    const w = await gitHubWalk(async (turn, sh) => {
        const { prompt, cwd } = turn.options;
        const must = async (command: string) => {
            const { code, stdout, stderr } = await sh(command);
            if (code !== 0) throw new Error(`${command}: ${stdout}${stderr}`);
            return stdout.trim();
        };
        seen.push({ chat: cwd, prompt, head: await must('git rev-parse HEAD') });
        if (prompt.includes('Repair the menu')) {
            await must('git switch -q -c menu && echo menu > menu.ts && git add . && git commit -qm Menu');
            await must('git push -q -u origin menu && clowdy git pr-create --title Menu --body "By an agent"');
            return 'Opened';
        }
        if (prompt.startsWith('The checks of')) {
            await must('echo repaired > menu.ts && git commit -qam Repaired && git push -q');
            return undefined;
        }
        if (prompt.includes('@clowdy-test fix this')) {
            await must('echo fixed > login.ts && git add . && git commit -qm "Fix the finding" && git push -q');
            await must('clowdy automation reply "Fixed, as @ann asked"');
            return 'Fixed';
        }
        const files = await must('git diff --name-only origin/main...HEAD');
        await must(`clowdy automation reply "One finding in ${files}, @clowdy-test"`);
        return 'One finding';
    });
    const review = await w.enable((await w.create(reviewAPullRequest())).id);
    const comments = (number: number) => w.d.organization.pulls[number - 1]!.comments;

    // Somebody of the team opens one, and it is reviewed on its commit.
    const { number, commit } = w.pull('login', { 'login.ts': 'wrong' });
    await w.opened(number);
    expect([await w.ended(), w.failures]).toMatchObject([{ state: 'succeeded', checkout: { commit } }, []]);
    expect(seen[0]).toMatchObject({ head: commit });
    expect(comments(number)).toEqual(['One finding in login.ts, @\u200Bclowdy-test']);

    // What the App wrote comes back as an event and starts nothing, and neither does a stranger.
    await w.say(number, comments(number)[0]!, APP_BOT);
    await w.say(number, '@clowdy-test fix this for me', EVE);

    await w.say(number, '@clowdy-test fix this');
    expect([await w.ended(1), w.failures]).toMatchObject([
        { state: 'succeeded', trigger: { event: { by: 'ann' } } },
        [],
    ]);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.chat).toBe(seen[0]!.chat);
    const fixed = w.tip('refs/heads/login');
    expect(git(w.bare, 'rev-parse', `${fixed}^`)).toBe(commit);
    expect(git(w.bare, 'show', `${fixed}:login.ts`)).toBe('fixed');
    expect(comments(number)[1]).toBe('Fixed, as @\u200Bann asked');

    // The checks of a pull request of a person are theirs.
    await w.deliver(checksEvent('failure', { number, commit: fixed, at: w.now() }));

    // An automation opens one: it is reviewed too, and its own chat repairs the checks.
    const fix = await w.create({
        name: 'Fix',
        where: { device: 'Workspace', folder: 'app' },
        flow: [{ agent: 'fix', do: 'Repair the menu' }],
    });
    await w.enable(fix.id);
    await w.start(fix.id);
    await w.ended(2);
    await w.opened(2, APP_BOT);
    expect([await w.ended(3), w.failures]).toMatchObject([
        { automation: { id: review.id }, state: 'succeeded', checkout: { commit: w.tip('refs/heads/menu') } },
        [],
    ]);
    const opened = w.tip('refs/heads/menu');
    await w.deliver(checksEvent('failure', { number: 2, commit: opened, at: w.now() }));
    await waitFor(() => w.tip('refs/heads/menu') !== opened, 'the repair', 20_000);
    expect(seen.at(-1)!.chat).toBe(seen[2]!.chat);
    expect(git(w.bare, 'show', 'refs/heads/menu:menu.ts')).toBe('repaired');

    expect(seen).toHaveLength(5);
    expect(await w.runs('?limit=100')).toHaveLength(4);
    expect(w.failures).toEqual([]);
}, 120_000);
