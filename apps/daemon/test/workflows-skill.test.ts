import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { getChat } from '../src/db/chats';
import { getProject } from '../src/db/projects';
import { getWorkflowRun, listWorkflowCalls } from '../src/db/workflowRuns';
import { toolsFor } from '../src/runs/tools';
import { defaultSystemSkillsSource } from '../src/skills/materialize';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, toolDeps, waitFor } from './helpers';

import type { Chat } from '@clowdy/protocol';
import type { EngineEvent } from '../src/engine/types';
import type { Harness, Script, Turn } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** One whole script of the workflows skill: a fenced `js` block that starts with `export const meta`. */
interface Example {
    /** Where it is, as `references/patterns.md:42`. */
    where: string;
    name: string;
    source: string;
}

const skillFolder = join(defaultSystemSkillsSource(), 'skills', 'workflows');

/** The Markdown of the skill and of its references, by path relative to the skill. */
function skillMarkdown(): Array<{ file: string; text: string }> {
    const files = ['SKILL.md', ...readdirSync(join(skillFolder, 'references')).map(name => join('references', name))];

    return files.map(file => ({ file, text: readFileSync(join(skillFolder, file), 'utf8') }));
}

/** Every whole script in the skill's Markdown. A fragment, a command or a script of another language is not one. */
function examples(): Example[] {
    return skillMarkdown().flatMap(({ file, text }) =>
        [...text.matchAll(/^```js\n([\s\S]*?)\n```$/gm)]
            .filter(match => match[1].trimStart().startsWith('export const meta'))
            .map(match => ({
                where: `${file}:${text.slice(0, match.index).split('\n').length + 1}`,
                name: /name:\s*'([a-z0-9-]+)'/.exec(match[1])?.[1] ?? 'unnamed',
                source: match[1],
            }))
    );
}

/**
 * The `args` each example is validated and run with, by its `meta.name`. A script that declares an `inputSchema` is checked against them, so they must fit it.
 * A new example needs its entry here: the test says so when it is missing.
 */
const ARGS: Record<string, unknown> = {
    'review-areas': { areas: ['api', 'ui'] },
    'check-areas': { areas: ['api', 'ui'] },
    'review-change': { change: 'the branch against main', dimensions: ['correctness', 'security'] },
    'survey-subsystems': {
        subsystems: ['api', 'ui', 'daemon'],
        question: 'How does a request get from the app to the daemon?',
    },
    'design-panel': {
        problem: 'Keep the sidebar fast with 10,000 chats',
        angles: ['the simplest thing that works', 'reuse what exists', 'change the data model'],
        criteria: ['risk', 'cost to build'],
    },
    'release-gate': {
        steps: [
            { name: 'build', command: 'bun run build' },
            { name: 'test', command: 'bun run test' },
            { name: 'lint', command: 'bun run lint' },
        ],
    },
    'find-edge-cases': { subject: 'the CSV export of the invoices list' },
    'migrate-files': { files: ['src/a.ts', 'src/b.ts', 'src/c.ts'], rule: 'Use logger.info instead of console.log' },
    'summarise-modules': { modules: ['api', 'ui', 'daemon'] },
};

/** A value of the shape a schema of the subset describes, with one item in each array, so that the code behind it runs. */
function sample(schema: any): unknown {
    if (schema.enum !== undefined) {
        return schema.enum[0];
    }

    if (schema.const !== undefined) {
        return schema.const;
    }

    switch (Array.isArray(schema.type) ? schema.type[0] : schema.type) {
        case 'object':
            return Object.fromEntries(
                (schema.required ?? []).map((key: string) => [key, sample(schema.properties?.[key] ?? {})])
            );
        case 'array':
            return [sample(schema.items ?? { type: 'string' })];
        case 'string':
            return 'text';
        case 'integer':
        case 'number':
            return schema.minimum ?? 1;
        case 'boolean':
            return true;
        default:
            return null;
    }
}

describe('the scripts of the workflows skill', () => {
    test('are found, each with the arguments this test gives it', () => {
        const found = examples();

        // A format change that stopped the search from finding scripts would make every other check here pass for nothing.
        expect(found.length).toBeGreaterThanOrEqual(9);
        expect(found.map(example => example.name).sort()).toEqual(Object.keys(ARGS).sort());
        expect(new Set(found.map(example => example.name)).size).toBe(found.length);
    });

    test('validate through workflow_validate, the way an agent checks them before it runs one', async () => {
        const h = await startHarness();

        harnesses.push(h);

        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { store, runs } = h.daemon.services;
        const orchestrator = runs.createRun({
            project: getProject(store.db, project.id)!,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Plan',
        });
        const validate = toolsFor(toolDeps(h.daemon.services), orchestrator, runs.modeOf(orchestrator)).find(
            tool => tool.name === 'workflow_validate'
        );

        expect(validate).toBeDefined();

        const check = (script: string, args?: unknown): Promise<any> =>
            validate!.execute(
                { script, ...(args !== undefined && { args: JSON.stringify(args) }) },
                new AbortController().signal
            );

        for (const example of examples()) {
            const answer = await check(example.source, ARGS[example.name]);

            expect({ where: example.where, errors: answer.errors }).toEqual({ where: example.where, errors: [] });
            expect(answer).toMatchObject({ ok: true, name: example.name });
        }

        // The check can fail: arguments that do not fit a script's `inputSchema`, a `meta` that is not a literal, and a body that does not compile.
        const withSchema = examples().find(example => example.name === 'review-change')!;

        expect((await check(withSchema.source, { change: 'a branch', dimensions: 'security' })).ok).toBe(false);
        expect((await check("export const meta = { name: 'bad-meta', description: 'x'.trim() };\nreturn 1;")).ok).toBe(
            false
        );
        expect((await check("export const meta = { name: 'bad-body', description: 'x' };\nconst a = ;")).ok).toBe(
            false
        );
    });

    test('run to the end with an agent that answers what each schema asks, so their options and their code are right too', async () => {
        const found = examples();
        const start = 'Start every example workflow';
        const submitted: string[] = [];
        const engine = new ScriptEngine(async function* (turn: Turn): AsyncGenerator<EngineEvent> {
            yield { type: 'session', sessionId: `s-${turn.number}` };

            const prompt = turn.options.prompt;
            const schema = /```json\n([\s\S]*?)\n```/.exec(prompt)?.[1];

            if (prompt.includes(start)) {
                // The orchestrator's turn starts each example, as its model would.
                for (const example of found) {
                    const answer = yield* turn.call('workflow_run', {
                        script: example.source,
                        args: JSON.stringify(ARGS[example.name]),
                    });

                    submitted.push(answer.runId);
                }
            } else if (schema !== undefined) {
                yield* turn.call('workflow_result', { value: sample(JSON.parse(schema)) });
            }

            yield { type: 'text', delta: 'Done', done: true };
            yield { type: 'done', result: 'Done' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine), workflowDelay: async () => undefined });

        harnesses.push(h);

        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };

        h.ok('chat.send', { chatId: chat.id, text: start });
        await waitFor(() => submitted.length === found.length, 'the examples to start', 30_000);

        const { store } = h.daemon.services;
        const states = () => submitted.map(runId => getWorkflowRun(store.db, runId)?.state);

        await waitFor(
            () => states().every(state => state !== 'queued' && state !== 'running'),
            'the examples to end',
            60_000
        );

        expect(
            submitted.map((runId, index) => ({
                name: found[index].name,
                state: getWorkflowRun(store.db, runId)?.state,
                error: (getWorkflowRun(store.db, runId) as { error?: string } | undefined)?.error,
            }))
        ).toEqual(found.map(example => ({ name: example.name, state: 'succeeded', error: undefined })));

        // `pipeline` and `parallel` turn a call that failed, a misspelled option included, into `null` and the run still succeeds: so every call must have succeeded too.
        for (const [index, runId] of submitted.entries()) {
            const calls = listWorkflowCalls(store.db, runId);

            expect({ name: found[index].name, calls: calls.length > 0 }).toEqual({
                name: found[index].name,
                calls: true,
            });
            expect({
                name: found[index].name,
                failed: calls.filter(call => call.state !== 'succeeded').map(call => `${call.label}: ${call.error}`),
            }).toEqual({ name: found[index].name, failed: [] });
        }

        // Let the origin take the messages that tell it the runs ended before the daemon stops, so that no turn starts on a closed database.
        await waitFor(
            () => submitted.every(runId => getWorkflowRun(store.db, runId)?.notice !== 'pending'),
            'the origin to be told',
            10_000
        );

        let seen = -1;

        await waitFor(
            () => {
                const settled =
                    seen === engine.turns.length &&
                    h.run(getChat(store.db, chat.id)?.orchestratorRunId as string).status === 'succeeded';

                seen = engine.turns.length;

                return settled;
            },
            'the origin to rest',
            10_000
        );
    }, 120_000);
});
