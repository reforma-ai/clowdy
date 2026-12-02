import { runProgram } from '../process/run';

import type { AgentModels } from '@clowdy/protocol';
import type { ProbeContext } from './types';

/** Pi's CLI lists the available provider/model pairs in fixed-width columns. */
export async function piModels(context: ProbeContext): Promise<AgentModels> {
    const run = await runProgram(context.program, ['--list-models'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });
    if (run.error || run.timedOut || run.code !== 0) {
        return { state: 'error', models: [], detail: 'Pi could not list its models' };
    }

    const lines = run.stdout.split(/\r?\n/);
    const header = lines.findIndex(line => /^provider\s+model\s+context\s+max-out\s+thinking\s+images\s*$/.test(line));
    if (header < 0) return { state: 'error', models: [], detail: 'Pi listed no available models' };
    const columns = lines[header]!;
    const modelStart = columns.indexOf('model');
    const contextStart = columns.indexOf('context');
    const ids = new Set<string>();
    for (const row of lines.slice(header + 1)) {
        const provider = row.slice(0, modelStart).trim();
        const model = row.slice(modelStart, contextStart).trim();
        const rest = row.slice(contextStart).trim();
        if (!provider || !model || !/^\S+\s+\S+\s+(?:yes|no)\s+(?:yes|no)\s*$/.test(rest)) continue;
        ids.add(`${provider}/${model}`);
    }
    return ids.size
        ? { state: 'ok', models: [...ids].map(id => ({ id, name: id })), fetchedAt: context.now() }
        : { state: 'error', models: [], detail: 'Pi listed no available models' };
}
