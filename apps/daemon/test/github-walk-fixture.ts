import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ANN, commentEvent, pullRequestEvent, TEST_APP } from '../../../packages/integrations/src/github/payloads';
import { BackendSecretBox } from '../src/backend/secretBox';
import { cloudAutomations, QUICK_RUNS } from './automation-cloud-fixture';
import { play } from './automation-devices-fixture';
import { cleanup } from './backend-workspace-fixture';
import { git, ScriptEngine, scriptEngines, startHarness, tempDir, waitFor } from './helpers';
import { organizationDevice } from './organization-github-fixture';
import { json } from './shared-device-fixture';

import type { AutomationDocument, AutomationEventTrigger, AutomationRunListItem } from '@clowdy/protocol';
import type { Dialect } from './automation-store-fixture';
import type { Script, Turn } from './helpers';

export type Agent = (
    turn: Turn,
    sh: (command: string) => Promise<{ stdout: string; stderr: string; code: number }>
) => Promise<string | undefined>;

/** Cloud with the GitHub module, a device that only reaches GitHub through the Organization, and GitHub with its Git. `agent` is what an agent does in its turn. */
export async function gitHubWalk(agent: Agent, { dialect = 'sqlite' }: { dialect?: Dialect } = {}) {
    let d: Awaited<ReturnType<typeof organizationDevice>>;
    const failures: unknown[] = [];
    const script: Script = async function* (turn) {
        yield { type: 'session', sessionId: `s-${turn.options.cwd}` };
        const { chatId } = d.h.store.db
            .query(
                'SELECT c.id AS chatId FROM chats c JOIN workspaces w ON w.id=c.workspace_id WHERE w.path=? ORDER BY c.created_at DESC'
            )
            .get(turn.options.cwd) as { chatId: string };
        let result: string | undefined;
        try {
            result = await agent(turn, (await d.shell(chatId)).sh);
        } catch (error) {
            failures.push(error);
            throw error;
        }
        if (result !== undefined) yield* turn.call('automation_done', { result });
        yield { type: 'done' };
    };
    d = await organizationDevice({ script, service: true, dialect });
    Object.assign(d.organization.installation.permissions, { issues: 'write', checks: 'read' });
    const c = await cloudAutomations({ on: d });
    const connectionId = `int_${crypto.randomUUID()}`;
    const values = new BackendSecretBox(c.store.directory).sealJson(
        { installation: '11', account: 'acme' },
        { teamId: d.org.id, serverId: connectionId, field: 'connection' }
    );
    await c.store.db.write(tx =>
        tx.execute(
            `INSERT INTO integration_connections (id, "teamId", service, name, "nameKey", account, address, "values", "createdAt", "accountKey")
             VALUES ($1,$2,'github','acme','acme','acme','',$3,1,'11')`,
            [connectionId, d.org.id, values]
        )
    );

    const bare = join(d.organization.root!, 'acme/app.git');
    /** Somebody else with the repository. */
    const other = join(tempDir('walk-other'), 'app');
    git(bare, 'clone', '-q', bare, other);
    /** Commits files on a branch there. A file of a fork goes nowhere but to `refs/pull`. */
    const write = (branch: string, files: Record<string, string>) => {
        git(other, 'fetch', '-q', 'origin');
        const has = (name: string) => git(other, 'for-each-ref', `refs/remotes/origin/${name}`) !== '';
        git(other, 'switch', '-q', '-C', branch, has(branch) ? `origin/${branch}` : 'origin/main');
        for (const [name, text] of Object.entries(files)) {
            mkdirSync(dirname(join(other, name)), { recursive: true });
            writeFileSync(join(other, name), text);
        }
        git(other, 'add', '-A', '-f');
        git(other, 'commit', '-qm', `Change ${Object.keys(files)[0]}`);
        return git(other, 'rev-parse', 'HEAD');
    };
    const pull = (branch: string, files: Record<string, string>, { isForeign = false } = {}) => {
        const commit = write(branch, files);
        const number = d.organization.pulls.length + 1;
        if (!isForeign) git(other, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
        git(other, 'push', '-q', 'origin', `HEAD:refs/pull/${number}/head`);
        d.organization.pulls.push({
            number,
            title: 'Fix the login',
            head: branch,
            base: 'main',
            comments: [],
            openedAt: new Date().toISOString(),
            ...(isForeign && { isForeign }),
        } as never);
        return { number, commit };
    };

    let count = 0;
    const base = new URL(d.f.url);
    const deliver = async ({ event, payload }: { event: string; payload: object }) => {
        const body = JSON.stringify(payload);
        const response = await fetch(new URL('/v1/integrations/github/events', base), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-github-event': event,
                'x-github-delivery': `walk-${++count}`,
                'x-hub-signature-256': `sha256=${createHmac('sha256', TEST_APP.webhookSecret).update(body).digest('hex')}`,
            },
            body,
        });
        if (response.status !== 200) throw new Error(`${response.status} ${await response.text()}`);
    };
    const now = () => new Date().toISOString();
    const opened = (number: number, author = ANN) => deliver(pullRequestEvent('opened', { number, author, at: now() }));
    const say = (number: number, words: string, by = ANN) => deliver(commentEvent(words, { number, by, at: now() }));

    const automate = async (on: Partial<AutomationEventTrigger>[], more: Partial<AutomationDocument> = {}) => {
        const made = await c.create({
            name: 'Review',
            triggers: on.map(each => ({ type: 'event', connection: 'acme', on: 'opened', ...each })),
            where: { device: 'Workspace', folder: 'app', chat: 'same' },
            flow: [{ agent: 'review', do: 'Review it' }],
            ...more,
        });
        return c.enable(made.id);
    };
    /** The run that is the newest but `before` of them, when it has ended. */
    const ended = (after = 0) =>
        waitFor<AutomationRunListItem>(
            async () => {
                const runs = (await c.runs('?limit=100')).toReversed();
                return runs[after]?.finishedAt ? runs[after] : undefined;
            },
            `run ${after + 1} to end: ${failures.join()}`,
            60_000
        );
    /** One more device of the same owner in the Organization, without the repository. `script` is what its agents do. */
    const secondDevice = async (name: string, script: Script) => {
        const h = await startHarness(
            {},
            {
                engines: scriptEngines(new ScriptEngine(script)),
                automations: QUICK_RUNS,
                githubGitServer: d.organization.git.url,
            }
        );
        cleanup.push(() => h.stop());
        const { machines, client, url } = d.f;
        const { code } = await c.store.db.write(tx => machines.createPairing(tx, client.principal));
        const paired = await h.fetch('/v1/backend-worker/pair', json({ url, code, name }));
        const { machine } = (await paired.json()) as { machine: { id: string } };
        await c.store.db.write(async tx => {
            await machines.update(tx, client.principal, machine.id, { controllerRequired: true }, false);
            await c.store.resourceAccess.setAccess(tx, client.principal, d.org.id, 'machine', machine.id, {
                mode: 'all',
            });
        });
        play({ h }, { fake: { signIn: { status: 'signed-in', account: { method: 'subscription' } } } });
        await waitFor(() => c.device.isOnline(machine.id), `${name} to connect`, 15_000);
        return { h, machineId: machine.id };
    };
    const tip = (ref: string) => git(bare, 'rev-parse', ref);
    return {
        ...c,
        d,
        connectionId,
        bare,
        other,
        write,
        pull,
        deliver,
        opened,
        say,
        automate,
        ended,
        secondDevice,
        tip,
        now,
        failures,
    };
}
