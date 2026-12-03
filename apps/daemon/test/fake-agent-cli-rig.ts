import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { AgentRegistry } from '../src/engine/acp/registry';
import { Maintenance } from '../src/providers/maintenance';

import type { Provider } from '../src/providers/types';

/** The programs of Kimi Code and Qwen Code the tests fake (`fake-agent-cli.ts`). */
export type FakeKind = 'kimi' | 'qwen';

const FIXTURE = new URL('./fake-agent-cli.ts', import.meta.url).pathname;

const dirs: string[] = [];

/** Removes what the rigs made: call it from `afterEach`. */
export function cleanUpRigs(): void {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 300 && !check(); i++) await Bun.sleep(20);
}

/** A fake program of `kind` on a search path of its own, found by a registry that knows only `provider`, with the state folder `fake-agent-cli.ts` describes. */
export function fakeCliRig(kind: FakeKind, provider: Provider, version: string) {
    const dir = mkdtempSync(join(tmpdir(), `clowdy-${kind}-`));
    dirs.push(dir);
    const bin = join(dir, 'bin');
    const state = join(dir, 'state');
    mkdirSync(bin);
    mkdirSync(state);
    writeFileSync(join(state, 'version'), version);
    const program = join(bin, kind);
    writeFileSync(
        program,
        `#!/bin/sh\nFAKE_CLI_STATE='${state}' exec '${process.execPath}' '${FIXTURE}' ${kind} "$@"\n`,
        {
            mode: 0o755,
        }
    );
    const registry = new AgentRegistry({
        dataDir: join(dir, 'data'),
        discovery: new Discovery({ env: { PATH: `${bin}:/bin` }, loginPath: async () => '', installDirs: [] }),
        runtime: async () => process.execPath,
        providers: [provider],
    });

    return {
        dir,
        bin,
        state,
        program,
        registry,
        /** What the fake program was started with, one line each, and the options it was asked to set. */
        log: () => readFileSync(join(state, 'log'), 'utf8').trim().split('\n'),
        set: (name: string, value: string) => writeFileSync(join(state, name), value),
        signIn: () => writeFileSync(join(state, 'signed-in'), ''),
    };
}

/** The install and update buttons for the one agent of `registry`, as a card shows them: `info` decorated, `settle` waits for the job to end. */
export function maintenanceFor(registry: AgentRegistry, id: string, provider: Provider, dataDir: string) {
    const maintenance = new Maintenance(registry, new Map([[id, provider]]), dataDir, () => {});
    const info = async () => maintenance.decorate((await registry.list())[0]!);
    const settle = async () => {
        for (let attempt = 0; attempt < 300; attempt++) {
            const result = await info();

            if (result.maintenance?.state !== 'running') return result;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw new Error('Maintenance did not finish');
    };

    return { maintenance, info, settle };
}

/**
 * A machine with no copy of the agent, a fake `npm` that lays down a program of the version it was asked for (and logs what it was asked), and a fake `node` of the version given:
 * what Clowdy's own install of `provider.managedNpm` runs against. The vendor's release list is replaced by `latest`.
 */
export function bareMachine(provider: Provider, { nodeVersion, latest }: { nodeVersion: string; latest: string }) {
    const { id } = provider.spec;
    const binary = provider.managedNpm!.binary;
    const dir = mkdtempSync(join(tmpdir(), `clowdy-${id}-npm-`));
    dirs.push(dir);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'node'), `#!/bin/sh\necho v${nodeVersion}\n`, { mode: 0o755 });
    writeFileSync(
        join(bin, 'npm'),
        `#!/bin/sh
echo "$@" >> '${join(dir, 'npm.log')}'
prefix="$3"
for arg in "$@"; do version="\${arg##*@}"; done
/bin/mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\necho "%s"\\n' "$version" > "$prefix/node_modules/.bin/${binary}"
/bin/chmod +x "$prefix/node_modules/.bin/${binary}"
`,
        { mode: 0o755 }
    );
    const withRelease = { ...provider, latestRelease: async () => latest };
    const registry = new AgentRegistry({
        dataDir: join(dir, 'data'),
        discovery: new Discovery({ env: { PATH: `${bin}:/bin` }, loginPath: async () => '', installDirs: [] }),
        runtime: async () => process.execPath,
        providers: [withRelease],
    });

    return {
        dir,
        ...maintenanceFor(registry, id, withRelease, join(dir, 'data')),
        npmLog: () => readFileSync(join(dir, 'npm.log'), 'utf8').trim(),
        npmRan: () => readFileSyncOrUndefined(join(dir, 'npm.log')) !== undefined,
    };
}

function readFileSyncOrUndefined(path: string): string | undefined {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return undefined;
    }
}
