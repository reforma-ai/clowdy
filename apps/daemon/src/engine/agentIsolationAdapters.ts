import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';

import { unavailable } from '../errors';
import { runProgram } from '../process/run';

/** Provision pinned adapters without executing package code outside an agent sandbox. */
export class IsolatedAdapters {
    private readonly installs = new Map<string, Promise<{ directory: string; entry: string }>>();

    constructor(private readonly root: string) {}

    prepare(spec: string, bun: string): Promise<{ directory: string; entry: string }> {
        const pending = this.installs.get(spec);
        if (pending) return pending;

        const install = this.install(spec, bun).catch(error => {
            this.installs.delete(spec);
            throw error;
        });
        this.installs.set(spec, install);
        return install;
    }

    private async install(spec: string, bun: string): Promise<{ directory: string; entry: string }> {
        const separator = spec.lastIndexOf('@');
        const name = spec.slice(0, separator);
        const version = spec.slice(separator + 1);
        if (!/^(?:@[\w-]+\/)?[\w.-]+$/.test(name) || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) {
            throw unavailable('The isolated agent requires a pinned adapter package');
        }

        const directory = join(this.root, spec.replaceAll('/', '%2f'));
        const manifest = join(directory, 'node_modules', name, 'package.json');
        const entry = async () => {
            const pkg = JSON.parse(await readFile(manifest, 'utf8')) as {
                version?: string;
                bin?: string | Record<string, string>;
            };
            const binary =
                typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.[basename(name)] ?? Object.values(pkg.bin ?? {})[0]);
            if (pkg.version !== version || typeof binary !== 'string' || isAbsolute(binary)) {
                throw unavailable('The isolated adapter package has an invalid entry point');
            }
            const path = join(directory, 'node_modules', name, binary);
            if (relative(join(directory, 'node_modules', name), path).startsWith('..')) {
                throw unavailable('The isolated adapter entry point is outside its package');
            }
            return path;
        };
        try {
            return { directory, entry: await entry() };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }

        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(
            join(directory, 'package.json'),
            JSON.stringify({ private: true, dependencies: { [name]: version } }),
            { mode: 0o600 }
        );
        await writeFile(join(directory, 'bunfig.toml'), '', { mode: 0o600 });
        const installed = await runProgram(
            bun,
            [
                '--no-env-file',
                `--config=${join(directory, 'bunfig.toml')}`,
                'install',
                '--ignore-scripts',
                '--omit=optional',
                '--prefer-offline',
                '--no-progress',
            ],
            { cwd: directory, env: { PATH: '/usr/bin:/bin', HOME: homedir() }, timeoutMs: 60_000 }
        );
        if (installed.code !== 0)
            throw unavailable(`Could not prepare the pinned adapter for agent isolation: ${spec}`);
        return { directory, entry: await entry() };
    }
}
