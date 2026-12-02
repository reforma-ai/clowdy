import { runProgram } from '../process/run';
import { text } from './parse';

import type { AgentModel, AgentModels } from '@clowdy/protocol';
import type { ProbeContext, Provider } from './types';

/** The CLI lists its account-dependent models without opening a chat. */
export async function geminiModels(context: ProbeContext): Promise<AgentModels> {
    const run = await runProgram(context.program, ['--list-models', '--output-format', 'json'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });
    if (run.error || run.timedOut || run.code !== 0) {
        return { state: 'error', models: [], detail: 'Gemini CLI could not list its models' };
    }
    let rows: unknown;
    try {
        rows = JSON.parse(run.stdout);
    } catch {
        return { state: 'error', models: [], detail: 'Gemini CLI did not return a model list' };
    }
    const models = new Map<string, AgentModel>();
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || typeof row !== 'object') continue;
        const id = text(row.modelId);
        if (!id || models.has(id)) continue;
        const description = text(row.description);
        models.set(id, { id, name: text(row.name) ?? id, ...(description && { description }) });
    }
    return models.size
        ? { state: 'ok', models: [...models.values()], fetchedAt: context.now() }
        : { state: 'error', models: [], detail: 'Gemini CLI listed no models' };
}

export const gemini: Provider = {
    spec: {
        id: 'gemini',
        name: 'Gemini CLI',
        programs: ['gemini'],
        launch: { kind: 'binary', args: ['--acp'] },
        login: 'gemini',
    },
    models: geminiModels,
    permissions: {
        presets: [
            { id: 'ask', description: 'Asks before edits and commands' },
            { id: 'accept-edits', description: 'Applies edits and asks before other actions' },
            { id: 'full', description: 'Clowdy allows everything the agent asks permission for' },
        ],
        default: 'full',
        apply: preset => ({
            ...(preset === 'ask' ? { mode: 'default' } : preset === 'accept-edits' ? { mode: 'autoEdit' } : {}),
            ...(preset !== 'full' && { strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
