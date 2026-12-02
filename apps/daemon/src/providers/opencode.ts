import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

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

/** A missing executable can still have v2 state; installing v1 must not select an incompatible configuration. */
function existingOpenCodeState(): boolean {
    if (
        Object.entries(process.env).some(
            ([key, value]) => (key === 'OPENCODE_TUI_CONFIG' || key.startsWith('OPENCODE_CONFIG')) && value
        )
    )
        return true;
    const home = homedir();
    const roots = [
        process.env.XDG_CONFIG_HOME || join(home, '.config'),
        process.env.XDG_DATA_HOME || join(home, '.local', 'share'),
        process.env.XDG_STATE_HOME || join(home, '.local', 'state'),
    ];
    if (roots.some(root => !isAbsolute(root))) return true;
    for (const path of [...roots.map(root => join(root, 'opencode')), join(home, '.opencode')]) {
        try {
            statSync(path);
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
        }
    }
    return false;
}

export const opencode: Provider = {
    installGuide: 'https://opencode.ai/docs/',
    managedNpm: {
        package: 'opencode-ai',
        binary: 'opencode',
        postinstall: 'postinstall.mjs',
        initialVersion: '1.0.0',
        managedEnv: { OPENCODE_DISABLE_AUTOUPDATE: 'true' },
        installLabel: 'Install OpenCode 1',
        unavailable: action =>
            action === 'install' && existingOpenCodeState()
                ? 'Existing OpenCode settings or data may require another version; use the installation guide'
                : undefined,
    },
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
