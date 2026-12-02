import { runProgram } from '../process/run';

import type { AgentModels } from '@clowdy/protocol';
import type { ProbeContext, Provider } from './types';

/** List the installed account's model IDs without creating a session or making a model call. */
export async function openCodeModels(context: ProbeContext): Promise<AgentModels> {
    const run = await runProgram(context.program, ['models'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });

    if (run.error || run.timedOut || run.code !== 0) {
        return { state: 'error', models: [], detail: 'OpenCode could not list its models' };
    }

    const ids = [
        ...new Set(
            run.stdout
                .split('\n')
                .map(line => line.trim())
                .filter(line => /^[^\s/]+\/\S+$/.test(line))
        ),
    ];
    return ids.length
        ? { state: 'ok', models: ids.map(id => ({ id, name: id })), fetchedAt: context.now() }
        : { state: 'error', models: [], detail: 'OpenCode listed no models' };
}

export const opencode: Provider = {
    installGuide: 'https://opencode.ai/docs/',
    updateGuide: 'https://opencode.ai/docs/',
    async latestRelease(fetcher, signal, installedVersion) {
        const major = installedVersion?.split('.')[0];
        if (major !== '1' && major !== '2') throw new Error('Unknown OpenCode release channel');
        const name = major === '1' ? 'opencode-ai' : '@opencode%2fcli';
        const response = await fetcher(`https://registry.npmjs.org/${name}/latest`, { signal });
        if (!response.ok) throw new Error('Cannot read the OpenCode release');
        const data: unknown = await response.json();
        if (
            !data ||
            typeof data !== 'object' ||
            !('version' in data) ||
            typeof data.version !== 'string' ||
            !data.version.startsWith(`${major}.`)
        )
            throw new Error('Invalid OpenCode release');
        return data.version;
    },
    spec: {
        id: 'opencode',
        name: 'OpenCode',
        programs: ['opencode'],
        launch: { kind: 'binary', args: ['acp'] },
        login: 'opencode auth login',
    },
    models: openCodeModels,
};
