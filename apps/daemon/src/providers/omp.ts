import { runProgram } from '../process/run';
import { text } from './parse';

import type { AgentModel, AgentModels } from '@clowdy/protocol';
import type { ProbeContext, Provider } from './types';

/** The CLI lists models available to the current account without opening a session. */
export async function ompModels(context: ProbeContext): Promise<AgentModels> {
    const run = await runProgram(context.program, ['models', '--json'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });
    if (run.error || run.timedOut || run.code !== 0) {
        return {
            state: 'error',
            models: [],
            detail: 'omp could not list its models',
            detailMessage: { key: 'daemon_0c1ae717674f' },
        };
    }
    let data: unknown;
    try {
        data = JSON.parse(run.stdout);
    } catch {
        return {
            state: 'error',
            models: [],
            detail: 'omp did not return a model list',
            detailMessage: { key: 'daemon_31107705b6e2' },
        };
    }
    const rows: unknown[] =
        data && typeof data === 'object' && 'models' in data && Array.isArray(data.models) ? data.models : [];
    const models = new Map<string, AgentModel>();
    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const id = 'selector' in row ? text(row.selector) : undefined;
        if (!id || models.has(id)) continue;
        const efforts =
            'thinking' in row && Array.isArray(row.thinking)
                ? [...new Set((row.thinking as unknown[]).map(text).filter((value): value is string => !!value))]
                : [];
        models.set(id, {
            id,
            name: ('name' in row ? text(row.name) : undefined) ?? id,
            ...(efforts.length && { efforts }),
        });
    }
    return models.size
        ? { state: 'ok', models: [...models.values()], fetchedAt: context.now() }
        : {
              state: 'error',
              models: [],
              detail: 'omp listed no available models',
              detailMessage: { key: 'daemon_a2eaa142d409' },
          };
}

export const omp: Provider = {
    // The installer of the install page (`curl -fsSL https://omp.sh/install | sh`; read, not run, on 2026-12-02): a standalone binary in `~/.local/bin`. It asks nothing when it installs.
    installer: { url: 'https://omp.sh/install', shell: 'sh' },
    windowsInstaller: {
        url: 'https://raw.githubusercontent.com/can1357/oh-my-pi/main/scripts/install.ps1',
        switches: ['-Binary'],
    },
    // `omp update`: "Check for and install updates" (omp.sh install page and the CLI reference; not run on a machine with omp yet).
    updater: { args: ['update'] },
    installGuide: 'https://omp.sh/docs/install',
    updateGuide: 'https://omp.sh/docs/install',
    spec: {
        id: 'omp',
        name: 'omp',
        programs: ['omp'],
        launch: { kind: 'binary', args: ['acp'] },
        login: 'omp login',
        compact: '/compact',
    },
    terminalLogin: { args: ['login'] },
    models: ompModels,
    permissions: {
        presets: [
            {
                id: 'ask',
                description: 'Shows requests from OMP, including shell commands, deletion and moves',
                descriptionMessage: { key: 'daemon_5f2757a80e25' },
            },
            {
                id: 'full',
                description: 'Allows the requests OMP sends to Clowdy',
                descriptionMessage: { key: 'daemon_af617243b0e2' },
            },
        ],
        apply: preset => ({ answer: preset === 'full' ? 'allow' : 'ask' }),
    },
};
