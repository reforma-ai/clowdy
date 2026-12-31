/**
 * The Linux server package: the daemon, its Bun and ripgrep, the system skills, and the scripts that install and run it, as one tarball that
 * unpacks into one folder and installs without root (`server/clowdy-server.sh`, shipped as `bin/clowdy-server`).
 *
 *   bun scripts/server-bundle.ts <outdir> <version> <linux-x64|linux-arm64>
 *
 * writes `<outdir>/clowdy-server-<version>-<target>.tar.gz` and `.sha256` (the `sha256sum -c` format). The package holds:
 *
 *   VERSION, ARCH, PROTOCOL, BUILD.json   what it is, for the installer and `clowdy-server status`
 *   RELEASE-SOURCE.json                  the repository and public key for automatic updates, in official release packages
 *   install.sh, bin/clowdy-server         the installer and the control script
 *   bun/bun                               the Bun the repository pins (the x64 build is the baseline one, which runs on CPUs without AVX2)
 *   daemon/                               `main.js`, `mcp-stdio.js`, `clowdy.js` (`scripts/bundle.ts`), reporting `version` as `Health.version`;
 *                                         and the roles' entries: `backend.js` (the collaboration backend), `backend-admin.js` (its
 *                                         administrative CLI) and `machine.js` (pairing this host's daemon with backends)
 *   web/                                  the backend's web pages (`apps/web`), which `backend.js` serves (`src/backend/web.ts`)
 *   system-skills/                        the system skills plugin
 *   rg                                    ripgrep, a static build
 *   lib/ctl.js                            the helper the control script runs with that Bun (`server/ctl.ts`)
 *   licenses/                             this project's and the bundled programs'
 *
 * Bun and ripgrep come from `apps/desktop/scripts/bun-runtime.ts`, which downloads them once, checks them against the hashes pinned there, and
 * keeps them in `apps/desktop/runtime/<target>`.
 */
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { PROTOCOL_VERSION } from '@clowdy/protocol';
import { $ } from 'bun';

import { RELEASE_SOURCE_FILE, validateReleaseSource } from '../server/auto-update-setting';
import { bundleDaemon } from './bundle';
import { type TarFile, writeTar } from './server-tar';
import {
    checksumLine,
    isServerTarget,
    isValidVersion,
    packageName,
    SERVER_TARGETS,
    type ServerTarget,
    tarballName,
    arch as targetArch,
} from './server-target';

import type { ReleaseSource } from '../server/auto-update-setting';

const daemonRoot = path.resolve(import.meta.dir, '..');
const repoRoot = path.resolve(daemonRoot, '../..');
const desktopRoot = path.join(repoRoot, 'apps/desktop');
const webRoot = path.join(repoRoot, 'apps/web');

export interface ServerPackage {
    tarball: string;
    checksum: string;
    sha256: string;
    version: string;
    target: ServerTarget;
}

/** Bun and ripgrep for `target` in `apps/desktop/runtime/<target>`, fetched and verified by the desktop build's own script; its folder is returned. */
async function fetchRuntime(target: ServerTarget): Promise<string> {
    await $`bun ${path.join(desktopRoot, 'scripts/bun-runtime.ts')} ${target}`.cwd(desktopRoot);

    return path.join(desktopRoot, 'runtime', target);
}

async function gitState(): Promise<{ commit: string; dirty: boolean } | undefined> {
    try {
        const commit = (await $`git rev-parse HEAD`.cwd(repoRoot).quiet().text()).trim();
        const dirty = (await $`git status --porcelain`.cwd(repoRoot).quiet().text()).trim() !== '';

        return { commit, dirty };
    } catch {
        return undefined;
    }
}

async function copyFile(from: string, to: string, mode: number): Promise<void> {
    await mkdir(path.dirname(to), { recursive: true });
    await cp(from, to);
    await chmod(to, mode);
}

/**
 * The entries of the package's other roles, beside `main.js` (`server/README.md`, Roles). `backend.js` is left alone when `bundleDaemon`
 * wrote it already (the desktop bundle ships it as well), so the two never disagree.
 */
export const ROLE_ENTRIES = [
    { name: 'backend.js', source: 'src/backend/main.ts' },
    { name: 'backend-admin.js', source: 'src/backend/admin.ts' },
    { name: 'machine.js', source: 'src/backend/worker/cli.ts' },
] as const;

async function bundleRoles(outdir: string): Promise<void> {
    for (const { name, source } of ROLE_ENTRIES) {
        if (await Bun.file(path.join(outdir, name)).exists()) continue;

        const result = await Bun.build({
            entrypoints: [path.join(daemonRoot, source)],
            outdir,
            naming: name,
            target: 'bun',
        });

        if (!result.success) throw new AggregateError(result.logs, `${source} failed to bundle`);
    }
}

/** The backend's web pages, built by `apps/web`'s own Vite config into `outdir`, with workspace dependencies built first. */
async function buildWeb(outdir: string): Promise<void> {
    await $`bunx turbo run build --filter=${'@clowdy/web^...'}`.cwd(repoRoot).quiet();
    await $`bun run build --outDir ${outdir} --emptyOutDir`.cwd(webRoot).quiet();
}

/** Lays out the package in `folder`. */
async function layOut(
    folder: string,
    version: string,
    target: ServerTarget,
    releaseSource?: ReleaseSource
): Promise<void> {
    const runtime = await fetchRuntime(target);
    const serverSrc = path.join(daemonRoot, 'server');
    const systemSkills = path.join(repoRoot, 'packages/system-skills');

    await copyFile(path.join(runtime, 'bun'), path.join(folder, 'bun/bun'), 0o755);
    await copyFile(path.join(runtime, 'VERSION'), path.join(folder, 'bun/VERSION'), 0o644);
    await copyFile(path.join(runtime, 'rg'), path.join(folder, 'rg'), 0o755);
    await copyFile(path.join(runtime, 'rtk-bin/rtk'), path.join(folder, 'rtk-bin/rtk'), 0o755);
    await copyFile(path.join(runtime, 'rtk-LICENSE'), path.join(folder, 'licenses/rtk-LICENSE'), 0o644);

    for (const name of await readdir(runtime)) {
        if (name.startsWith('ripgrep-'))
            await copyFile(path.join(runtime, name), path.join(folder, 'licenses', name), 0o644);
    }

    await copyFile(path.join(runtime, 'RG_VERSION'), path.join(folder, 'licenses/RG_VERSION'), 0o644);

    for (const name of ['LICENSE', 'NOTICE', 'THIRD-PARTY-LICENSES.md']) {
        await copyFile(path.join(repoRoot, name), path.join(folder, 'licenses', name), 0o644);
    }

    await bundleDaemon(path.join(folder, 'daemon'), version);
    await bundleRoles(path.join(folder, 'daemon'));

    // The plugin is its manifest and its skills; the package's scripts and configs stay behind.
    await cp(path.join(systemSkills, '.claude-plugin'), path.join(folder, 'system-skills/.claude-plugin'), {
        recursive: true,
    });
    await cp(path.join(systemSkills, 'skills'), path.join(folder, 'system-skills/skills'), { recursive: true });

    // The control script's helper, as JavaScript for that Bun.
    const helper = await Bun.build({
        entrypoints: [path.join(serverSrc, 'ctl.ts')],
        outdir: path.join(folder, 'lib'),
        naming: 'ctl.js',
        target: 'bun',
    });

    if (!helper.success) throw new AggregateError(helper.logs, 'The server helper failed to bundle');

    await copyFile(path.join(serverSrc, 'clowdy-server.sh'), path.join(folder, 'bin/clowdy-server'), 0o755);
    await copyFile(path.join(serverSrc, 'install.sh'), path.join(folder, 'install.sh'), 0o755);

    const bunVersion = (await readFile(path.join(runtime, 'VERSION'), 'utf8')).trim();
    const rgVersion = (await readFile(path.join(runtime, 'RG_VERSION'), 'utf8')).trim();
    const git = await gitState();

    await writeFile(path.join(folder, 'VERSION'), `${version}\n`);
    await writeFile(path.join(folder, 'ARCH'), `${targetArch(target)}\n`);
    await writeFile(path.join(folder, 'PROTOCOL'), `${PROTOCOL_VERSION}\n`);
    if (releaseSource) await writeFile(path.join(folder, RELEASE_SOURCE_FILE), `${JSON.stringify(releaseSource)}\n`);
    await writeFile(
        path.join(folder, 'BUILD.json'),
        `${JSON.stringify({ version, target, bun: bunVersion, ripgrep: rgVersion, protocol: PROTOCOL_VERSION, ...git }, null, 4)}\n`
    );
}

/** Every file below `folder` as tar entries under `top/`, with the permission bits of the executables kept. */
async function collect(folder: string, top: string, below = ''): Promise<TarFile[]> {
    const files: TarFile[] = [];

    for (const entry of await readdir(path.join(folder, below), { withFileTypes: true })) {
        const relative = below === '' ? entry.name : `${below}/${entry.name}`;

        if (entry.isDirectory()) {
            files.push(...(await collect(folder, top, relative)));
        } else if (entry.isFile()) {
            const full = path.join(folder, relative);
            const { mode } = await stat(full);

            files.push({
                path: `${top}/${relative}`,
                data: new Uint8Array(await readFile(full)),
                mode: mode & 0o111 ? 0o755 : 0o644,
            });
        }
    }

    return files;
}

/** Builds the package for `target` at `version` into `outdir`. */
export async function buildServerPackage(
    outdir: string,
    version: string,
    target: ServerTarget,
    releaseSource?: ReleaseSource
): Promise<ServerPackage> {
    const [built] = await buildServerPackages(outdir, version, [target], releaseSource);
    return built!;
}

/** Builds the packages for this release with the same portable web assets. */
export async function buildServerPackages(
    outdir: string,
    version: string,
    targets: readonly ServerTarget[],
    releaseSource?: ReleaseSource
): Promise<ServerPackage[]> {
    if (!isValidVersion(version)) {
        throw new Error(
            `"${version}" is not a version: use letters, digits and . _ + -, starting with a letter or a digit`
        );
    }

    for (const target of targets) {
        if (!isServerTarget(target))
            throw new Error(
                `Unknown target "${target}": the server package is built for ${SERVER_TARGETS.join(' and ')}`
            );
    }
    if (targets.length === 0) return [];

    const source = releaseSource && validateReleaseSource(releaseSource);
    const work = await mkdtemp(path.join(tmpdir(), 'clowdy-server-'));

    try {
        await buildWeb(path.join(work, 'web'));
        const packages: ServerPackage[] = [];
        for (const target of targets) {
            const top = packageName(version, target);
            const folder = path.join(work, top);
            await mkdir(folder, { recursive: true });
            await layOut(folder, version, target, source);

            const files = await collect(folder, top);
            files.push(...(await collect(work, top, 'web')));
            const archive = gzipSync(writeTar(files), { level: 9 });
            const sha256 = createHash('sha256').update(archive).digest('hex');
            const name = tarballName(version, target);

            await mkdir(outdir, { recursive: true });
            await writeFile(path.join(outdir, name), archive);
            await writeFile(path.join(outdir, `${name}.sha256`), checksumLine(sha256, name));
            packages.push({
                tarball: path.join(outdir, name),
                checksum: path.join(outdir, `${name}.sha256`),
                sha256,
                version,
                target,
            });
            await rm(folder, { recursive: true, force: true });
        }

        return packages;
    } finally {
        await rm(work, { recursive: true, force: true });
    }
}

if (import.meta.main) {
    const [outdir, version, target] = process.argv.slice(2);

    if (!outdir || !version || !target || !isServerTarget(target)) {
        console.error(`Usage: bun scripts/server-bundle.ts <outdir> <version> <${SERVER_TARGETS.join('|')}>`);
        process.exit(1);
    }

    const built = await buildServerPackage(path.resolve(outdir), version, target);

    console.log(`${built.tarball}\nsha256 ${built.sha256}`);
}
