import { runProgram } from '../process/run';

import type { AgentModel, AgentModels } from '@clowdy/protocol';
import type { ProbeContext } from './types';

/**
 * The reasoning levels of Pi (`pi --help`, `--thinking`), in its own order. The listing says only whether a model reasons (`thinking` is `yes` or `no`), not which
 * levels it takes: Pi offers `off` to `high` to any reasoning model and `xhigh` and `max` only to a model whose entry in its `models.json` opts in, and it clamps
 * a level the model lacks. A level the model does not take is therefore logged and left to Pi (`applyChoices`), as for any agent.
 */
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** The level Pi starts on (`defaultThinkingLevel` of its settings). */
const PI_DEFAULT_LEVEL = 'medium';

/** Pi's CLI lists the available provider/model pairs in fixed-width columns. */
export async function piModels(context: ProbeContext): Promise<AgentModels> {
    const run = await runProgram(context.program, ['--list-models'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });
    if (run.error || run.timedOut || run.code !== 0) {
        return {
            state: 'error',
            models: [],
            detail: 'Pi could not list its models',
            detailMessage: { key: 'daemon_7dc1715aa242' },
        };
    }

    const lines = run.stdout.split(/\r?\n/);
    const header = lines.findIndex(line => /^provider\s+model\s+context\s+max-out\s+thinking\s+images\s*$/.test(line));
    if (header < 0)
        return {
            state: 'error',
            models: [],
            detail: 'Pi listed no available models',
            detailMessage: { key: 'daemon_d2b63ade2136' },
        };
    const columns = lines[header]!;
    const modelStart = columns.indexOf('model');
    const contextStart = columns.indexOf('context');
    const models = new Map<string, AgentModel>();
    for (const row of lines.slice(header + 1)) {
        const provider = row.slice(0, modelStart).trim();
        const model = row.slice(modelStart, contextStart).trim();
        const rest = /^\S+\s+\S+\s+(yes|no)\s+(?:yes|no)\s*$/.exec(row.slice(contextStart).trim());
        if (!provider || !model || !rest) continue;
        const id = `${provider}/${model}`;
        models.set(
            id,
            rest[1] === 'yes'
                ? { id, name: id, efforts: [...PI_THINKING_LEVELS], defaultEffort: PI_DEFAULT_LEVEL }
                : { id, name: id }
        );
    }
    return models.size
        ? { state: 'ok', models: [...models.values()], fetchedAt: context.now() }
        : {
              state: 'error',
              models: [],
              detail: 'Pi listed no available models',
              detailMessage: { key: 'daemon_d2b63ade2136' },
          };
}
