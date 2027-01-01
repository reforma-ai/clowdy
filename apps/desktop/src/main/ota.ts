import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { isVersionAheadOf } from '@clowdy/lib/semver';

import { renameWhenFree } from './bundle';
import {
    type BundleFiles,
    type BundleManifest,
    MANIFEST_FILE,
    openManifest,
    RENDERER_DIR,
    rendererFiles,
    sha256,
} from './bundleManifest';
import { daemonHoldsLock, restoreDatabase } from './daemonFiles';
import { readTar, tarSize } from './tar';

const READY_TIMEOUT_MS = 30_000;
/** How far a backup's time may lag the launch's (a file system that keeps whole seconds) and still count as this launch's. */
const CLOCK_SLACK_MS = 2000;
/** What the first launch of a shell version waits for before its first window: manifests, then downloads. */
const CATCH_UP_MS = { manifest: 3000, install: 60_000 };
/** Background downloads may be slow, but must eventually release the check and try the other source. No window waits for them, so a slow network gets time for the manifest too. */
const BACKGROUND_MANIFEST_MS = 30_000;
const BACKGROUND_INSTALL_MS = 5 * 60_000;
/** How many bundles whose daemon came up healthy `state.json` remembers. */
const PROVEN_KEPT = 10;
const STATE_FILE = 'state.json';
/** A real manifest is a few hundred KB. */
const MANIFEST_LIMIT = 4_000_000;
/** Files hashed at once when an installed bundle is checked. */
const HASHES_AT_ONCE = 32;

const gunzipAsync = promisify(gunzip);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The bundle this process runs: its renderer is served from `app://clowdy`, and its daemon is the one the app wants. */
export interface RunningBundle {
    /** The bundle version; 0 for a development run's own sources. */
    version: number;
    /** The folder the renderer is served from. */
    rendererRoot: string;
    /** An installed bundle's folder (`daemon/`, `system-skills/`); null for the app's own copy. */
    dir: string | null;
    /** The renderer's files, which every read must match; null for the app's own copy, which the signed app carries. */
    rendererFiles: BundleFiles | null;
}

/**
 * `current` is the installed bundle to run, `previous` the one to fall back to; null means the app's own copy.
 * `unconfirmed`: `current` has not called `ready()` since it took over. A rejected version is never installed again.
 * `announceOnLaunch`: `current` was installed in the background and needs a confirmation when it first runs.
 * `proven`: bundles whose daemon came up healthy once, so a later failure of theirs is no reason to go back.
 * `shell`: the shell version whose first launch has had its catch-up.
 * `leftFeed`: the feed the channel was switched away from, until a bundle of the new one is newer, or is older and both
 * its page and its daemon have come up. While it is set, the new feed may also bring an older bundle.
 * `tooOld`: the newest older bundle whose daemon could not start after a switch, most likely on a database that the newer
 * one migrated. It is not rejected, as it may work another time, but only a newer one is tried until the next switch.
 * `belowOwn`: the version of the app's own copy that a switch went below; bundles older than that copy still run over it.
 */
interface OtaState {
    current: number | null;
    previous: number | null;
    unconfirmed: boolean;
    announceOnLaunch: boolean;
    rejected: number[];
    proven: number[];
    shell: string | null;
    leftFeed: string | null;
    tooOld: number | null;
    belowOwn: number | null;
}

const NO_STATE: OtaState = {
    current: null,
    previous: null,
    unconfirmed: false,
    announceOnLaunch: false,
    rejected: [],
    proven: [],
    shell: null,
    leftFeed: null,
    tooOld: null,
    belowOwn: null,
};

/** A launch waiting for a bundle: its progress, 0 to 1 once the download begins, and how long it waits. */
interface Waiting {
    onProgress: (fraction: number) => void;
    wait: { manifest: number; install: number };
    announceOnLaunch?: boolean;
    /** Bootstrap records the shell version with the new bundle so later launches can open it immediately. */
    shellVersion?: string;
}

export interface OtaOptions {
    /** `updatesDir(dataDir)`: installed bundles in `bundles/<version>`, the choice in `state.json`. */
    updates: string;
    /** The daemon's data folder: a bundle whose daemon fails its first start puts back the database it migrated there. */
    dataDir: string;
    /** The app's own copy: the floor every choice falls back to. */
    own: RunningBundle;
    shellVersion: string;
    /** Oldest bundle that can use the shell's preload API. */
    minBundleVersion?: number;
    /**
     * The shell's `PROTOCOL_VERSION`. A bundle must speak it: the shell compares daemons against it, so a protocol change
     * ships as a shell release (`publish-ota.ts` holds bundles back until one is out).
     */
    protocol: number;
    /** The Ed25519 key manifests must be signed with (SPKI PEM); empty turns OTA off and ignores installed bundles. */
    publicKey: string;
    /** Built-in channel keys accepted only for retained cached bundles. */
    trustedPublicKeys?: string[];
    /** Where `manifest.json` and the archives are published, without a trailing slash; empty turns checks off. */
    feed: string;
    /** The immutable bootstrap assets published with this shell. */
    bootstrapFeed?: string;
    /** The key those assets are signed with on every channel; without one, `publicKey`. */
    bootstrapPublicKey?: string;
    fetch: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
    /**
     * The bundle version the running daemon reports, if one runs: its folder is never deleted. Rejects when a daemon runs
     * but does not say which bundle it is; nothing is deleted then.
     */
    daemonVersion: () => Promise<number | undefined>;
    /** Restarts the app: into an installed bundle, or away from a rejected one. */
    relaunch: () => void;
    /** A bundle finished installing and runs from the next launch. */
    onInstalled?: (version: number) => void;
    log?: (message: string) => void;
    readyTimeoutMs?: number;
    catchUpMs?: typeof CATCH_UP_MS;
    backgroundManifestMs?: number;
    backgroundInstallMs?: number;
}

export type Ota = ReturnType<typeof createOta>;

/**
 * Over-the-air bundles: renderer, daemon, and system skills from one commit (`bundleManifest.ts`). At start the app runs
 * the newest installed bundle that verifies. A new shell checks for a newer bundle before opening its first window.
 * A check downloads a newer signed bundle,
 * checks every file against its manifest, renames it into place, and switches `state.json` with one rename; it runs
 * from the next launch. A bundle whose renderer does not call `ready()` within 30 seconds of its first launch is
 * rejected and the previous one runs; until it calls it, nothing is installed over it. A daemon it already started stays
 * (`fromOlderBundle`): it may have moved the database past what the previous bundle's daemon opens.
 */
export function createOta(options: OtaOptions) {
    const { own, updates, bootstrapFeed, log = () => undefined } = options;
    let { publicKey, feed } = options;
    let generation = 0;
    const trustedKeys = [...new Set([options.publicKey, ...(options.trustedPublicKeys ?? [])].filter(Boolean))];
    const bundles = path.join(updates, 'bundles');
    let running: RunningBundle = own;
    /** The running bundle took over at this launch and has not called `ready()` yet. */
    let onTrial = false;
    let checking: Promise<number | null> | undefined;
    /** The newest bundle installed during this run: it runs from the next launch. */
    let installedVersion: number | null = null;
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    /** A backup written since then is this launch's. */
    const launchedAt = Date.now();
    let daemonFailure: Promise<boolean> | undefined;
    /** Installs and prunes touch the same folder, one at a time. */
    const exclusive = oneAtATime();
    /** `state.json` changes one at a time, each from what the one before left: the page's `ready()` and a daemon coming up meet at start. */
    const stateTurn = oneAtATime();

    const enabled = () => Boolean(publicKey && feed);

    /** The newest installed bundle that verifies, is not rejected, and this shell can run; otherwise the app's own copy. */
    async function choose(): Promise<RunningBundle> {
        if (!trustedKeys.length) return (running = own);

        const state = await readState();

        // A newer shell's own copy wins again.
        const belowOwn = state.belowOwn === own.version;

        for (const version of [state.current, state.previous]) {
            if (version === null || state.rejected.includes(version)) continue;
            if (version <= own.version && !belowOwn) continue;

            const manifest = await installed(version);

            if (manifest) {
                const dir = path.join(bundles, String(version));

                onTrial = state.unconfirmed && version === state.current;

                return (running = {
                    version,
                    rendererRoot: path.join(dir, RENDERER_DIR),
                    dir,
                    rendererFiles: rendererFiles(manifest.files),
                });
            }
        }

        return (running = own);
    }

    /** Starts the ready clock when the running bundle is on its first launch. */
    function watchReady(): void {
        if (onTrial) {
            readyTimer = setTimeout(() => {
                rollBack().catch((error: unknown) =>
                    log(`Could not go back from bundle ${running.version}: ${errorText(error)}`)
                );
            }, options.readyTimeoutMs ?? READY_TIMEOUT_MS);
        }
    }

    /** Confirms a bundle on first render and tells that page whether to announce the applied update. */
    async function ready(): Promise<boolean> {
        if (!onTrial) return false;

        onTrial = false;
        clearTimeout(readyTimer);
        let announce = false;
        await changeState(state => {
            if (state.current !== running.version) return state;

            announce = state.announceOnLaunch;
            return settleSwitch({ ...state, unconfirmed: false, announceOnLaunch: false });
        });
        check().catch((error: unknown) => log(`The update check failed: ${errorText(error)}`));
        return announce;
    }

    /** Once the page and the daemon of an older bundle have come up, its channel only moves forward. */
    function settleSwitch(state: OtaState): OtaState {
        const isOlder = running.version < (state.previous ?? own.version);
        const works = !state.unconfirmed && state.current === running.version && state.proven.includes(running.version);

        return isOlder && works ? { ...state, leftFeed: null } : state;
    }

    async function rollBack(): Promise<void> {
        if (!onTrial) return;

        onTrial = false;
        await reject('did not start');
        options.relaunch();
    }

    /** Never runs the running bundle again; the next launch runs the one before it. */
    function reject(reason: string): Promise<void> {
        return changeState(state => {
            // Its page and its daemon both failed; the first failure already went back.
            if (state.rejected.includes(running.version)) return state;

            const back = running.version === state.current ? state.previous : null;

            log(`Bundle ${running.version} ${reason}; going back to ${back ?? "the app's own copy"}.`);

            // The previous bundle proves itself again; if it fails too, the app's own copy runs.
            return {
                ...state,
                current: back,
                previous: null,
                unconfirmed: back !== null,
                announceOnLaunch: false,
                rejected: [...state.rejected, running.version],
            };
        });
    }

    /**
     * The daemon of an older bundle could not start: back to the newer one it replaced, which the switch has kept. An
     * update may already wait in `current`, so that is not asked. Resolves false when the running bundle is no older one.
     */
    async function returnToNewer(): Promise<boolean> {
        let returned = false;
        await changeState(state => {
            const { previous } = state;
            if (previous === null || previous <= running.version || state.rejected.includes(running.version))
                return state;

            log(`Bundle ${running.version} could not start its daemon; going back to the newer ${previous}.`);
            returned = true;

            return {
                ...state,
                current: previous,
                previous: null,
                unconfirmed: true,
                announceOnLaunch: false,
                tooOld: running.version,
            };
        });

        return returned;
    }

    /** A daemon came up healthy reporting `version`: when that is the running bundle, its daemon is proven. */
    async function daemonUp(version: number | undefined): Promise<void> {
        if (!running.dir || version !== running.version) return;

        await changeState(state =>
            state.proven.includes(version)
                ? state
                : settleSwitch({ ...state, proven: [...state.proven, version].slice(-PROVEN_KEPT) })
        );
    }

    /**
     * The running bundle's daemon could not start, and none runs. On the first start of an installed bundle's daemon that
     * rejects the bundle, or only leaves it when a switch of the channel went back to it: the database it migrated in this launch comes back from the backup the migration wrote, and the
     * app relaunches on the previous bundle. Resolves true when it relaunches. A bundle whose daemon came up healthy once
     * fixes forward instead.
     */
    function daemonFailed(): Promise<boolean> {
        daemonFailure ??= (async () => {
            if (!running.dir || (await readState()).proven.includes(running.version)) return false;

            onTrial = false;
            clearTimeout(readyTimer);

            // A daemon stuck in its migration still holds the database; it is left alone.
            if (!(await daemonHoldsLock(options.dataDir))) {
                // The bundle goes all the same: its daemon did not start either way.
                const restored = await restoreDatabase(options.dataDir, launchedAt - CLOCK_SLACK_MS).catch(
                    (error: unknown) => {
                        log(
                            `Could not put back the database the daemon of bundle ${running.version} migrated: ${errorText(error)}`
                        );

                        return undefined;
                    }
                );

                if (restored) log(`Put back ${restored}, which the daemon of bundle ${running.version} migrated.`);
            }

            if (!(await returnToNewer())) await reject('could not start its daemon');
            options.relaunch();

            return true;
        })();

        return daemonFailure;
    }

    /**
     * Installs the published bundle when it is newer, or any other one after a switch of the channel, and this shell can
     * run it, for the next launch. Resolves to its
     * version, or null when there is nothing to install (or the running bundle is on trial). Rejects when the feed or
     * the download fails; what is installed stays.
     */
    function check(): Promise<number | null> {
        // A bundle on trial is never replaced: it would escape its rollback, and `previous` would be unproven.
        if (!enabled() || onTrial) return Promise.resolve(null);

        checking ??= (async () => {
            // The shell release can hold a newer compatible bundle than the OTA feed immediately after an upgrade.
            // Retry in the background if the first launch could not reach either source.
            const version = await installBest({
                onProgress: () => undefined,
                announceOnLaunch: true,
                wait: {
                    manifest: options.backgroundManifestMs ?? BACKGROUND_MANIFEST_MS,
                    install: options.backgroundInstallMs ?? BACKGROUND_INSTALL_MS,
                },
            });

            if (version !== null) {
                installedVersion = version;
                log(`Installed bundle ${version}; it runs from the next launch.`);
                options.onInstalled?.(version);
            }

            return version;
        })().finally(() => {
            checking = undefined;
        });

        return checking;
    }

    /**
     * On the first launch of a shell version, look for a newer bundle before opening the window. If the check fails,
     * the selected bundle starts and `check` retries in the background. Resolves true when a bundle was installed.
     */
    async function catchUp(onProgress: (fraction: number) => void): Promise<boolean> {
        if (!enabled()) return false;

        try {
            if (!(await markShellSeen()) || onTrial) return false;
            const version = await installBest({ onProgress, wait: options.catchUpMs ?? CATCH_UP_MS }, 'shared');

            if (version !== null) log(`Installed bundle ${version} before the first window.`);

            return version !== null;
        } catch (error) {
            log(`Could not install the newest bundle before the first window: ${errorText(error)}`);

            return false;
        }
    }

    /** Installs the newest usable first bundle from the current feed or this shell's bootstrap. */
    async function bootstrap(onProgress: (fraction: number) => void): Promise<void> {
        if (!publicKey || !feed) throw new Error('This app has no update feed or verification key');

        const waiting = { onProgress, wait: options.catchUpMs ?? CATCH_UP_MS, shellVersion: options.shellVersion };
        if ((await installBest(waiting)) === null) throw new Error('No compatible bundle is available');
    }

    /** Mark the shell before catch-up so a launch cut short does not wait again. */
    async function markShellSeen(): Promise<boolean> {
        let first = false;
        await changeState(state => {
            first = state.shell !== options.shellVersion;
            return first ? { ...state, shell: options.shellVersion } : state;
        });
        return first;
    }

    /** Try both sources in version order; a failed source never prevents using the other. */
    async function installBest(
        waiting: Waiting,
        installBudget: 'per-source' | 'shared' = 'per-source'
    ): Promise<number | null> {
        const selectedGeneration = generation;
        const sources = [
            { source: feed, key: publicKey },
            { source: bootstrapFeed, key: options.bootstrapPublicKey ?? publicKey },
        ];
        const errors: Array<{ source: string; message: string }> = [];

        const candidates = await Promise.all(
            sources
                .filter((item): item is { source: string; key: string } => Boolean(item.source))
                .map(async ({ source, key }) => {
                    try {
                        return await candidate(source, waiting, key);
                    } catch (error) {
                        errors.push({ source, message: errorText(error) });
                        return undefined;
                    }
                })
        );

        const usable = candidates.filter(item => item != null).sort((a, b) => b.manifest.version - a.manifest.version);
        // An optional catch-up has one download budget before it needs to open the cached bundle.
        const deadline = installBudget === 'shared' ? performance.now() + waiting.wait.install : undefined;
        for (const item of usable) {
            if (selectedGeneration !== generation) return null;
            const install = deadline === undefined ? waiting.wait.install : Math.ceil(deadline - performance.now());
            if (install <= 0) break;

            try {
                await installCandidate(item, { ...waiting, wait: { ...waiting.wait, install } });
                return item.manifest.version;
            } catch (error) {
                errors.push({ source: item.source, message: errorText(error) });
            }
        }

        // A healthy current OTA feed is enough when only the supplementary bootstrap is unavailable.
        if (errors.length && !(candidates[0] === null && errors.every(error => error.source !== feed))) {
            throw new Error(errors.map(error => error.message).join('; '));
        }
        return null;
    }

    async function candidate(source: string, waiting: Waiting, key: string) {
        const response = await fetchBody(`${source}/${MANIFEST_FILE}`, MANIFEST_LIMIT, waiting.wait.manifest);

        // Nothing published yet, or the repository is still private.
        if (response.status === 404) return undefined;

        if (!response.ok) throw new Error(`The bundle manifest answered ${response.status}`);

        const signed = new TextDecoder().decode(response.body);
        const manifest = openManifest(signed, key);
        const state = await readState();

        // What the next launch runs: after a switch it can be older than the running bundle.
        const next = installedVersion ?? running.version;
        // Only the channel's feed goes back: the bootstrap is the same on every channel.
        const allowDowngrade =
            state.leftFeed !== null &&
            source === feed &&
            manifest.version > (state.tooOld ?? 0) &&
            // It has gone back already: from the older bundle on, only forward.
            (state.current !== running.version || state.previous === null || state.previous < running.version);
        const wanted =
            manifest.version !== running.version &&
            (manifest.version > next || (allowDowngrade && manifest.version !== next));

        if (!wanted || state.rejected.includes(manifest.version) || !compatible(manifest)) return null;

        return { source, signed, manifest };
    }

    async function installCandidate(
        { source, signed, manifest }: { source: string; signed: string; manifest: BundleManifest },
        waiting: Waiting
    ): Promise<void> {
        // The state switches in the same turn as the install, so a prune never sees the new folder without the state that keeps it.
        await exclusive(async () => {
            await install(manifest, signed, source, waiting);
            await changeState(state => {
                const previous = fallback(state, manifest.version);
                const isOlder = manifest.version < (previous ?? own.version);

                return {
                    ...state,
                    current: manifest.version,
                    previous,
                    unconfirmed: true,
                    announceOnLaunch: waiting.announceOnLaunch === true,
                    // Its daemon came up before the newer one could migrate the database, so it has to prove itself again.
                    proven: isOlder ? state.proven.filter(version => version !== manifest.version) : state.proven,
                    shell: waiting.shellVersion ?? state.shell,
                    // When an older bundle fails, the channel's next one may be older too.
                    leftFeed: isOlder ? state.leftFeed : null,
                    belowOwn: manifest.version <= own.version ? own.version : state.belowOwn,
                };
            });
        });
        await prune();
    }

    /**
     * What to go back to when the next bundle fails: the running one. After a switch to an older bundle the newer daemon
     * stays and may have moved the database past what the older ones open, so the newer bundle is kept until the older
     * one's daemon has come up.
     */
    function fallback({ previous, proven }: OtaState, next: number): number | null {
        if (!running.dir) return null;

        const keepsNewer =
            previous !== null && previous > running.version && previous !== next && !proven.includes(running.version);

        return keepsNewer ? previous : running.version;
    }

    async function install(manifest: BundleManifest, signed: string, source: string, waiting: Waiting): Promise<void> {
        const target = path.join(bundles, String(manifest.version));

        // Installed by a run that ended before it wrote `state.json`, or kept from before a switch of the channel.
        if (await installed(manifest.version)) {
            if ((await readFile(path.join(target, MANIFEST_FILE), 'utf8')) === signed) return;
            // Both channels can publish one version. The other channel's copy is replaced, unless something runs from it.
            if (manifest.version === running.version || manifest.version === (await options.daemonVersion()))
                throw new Error('A different trusted bundle already uses this version');
        }

        const { name, sha256: archiveHash, size } = manifest.archive;

        // Before the request: a launch whose download stalls before it answers still shows why it waits.
        waiting.onProgress(0);

        let received = 0;
        const response = await fetchBody(`${source}/${name}`, size, waiting.wait.install, length => {
            received += length;
            waiting.onProgress(Math.min(received / size, 1));
        });
        if (!response.ok) throw new Error(`${name} answered ${response.status}`);
        const archive = response.body;

        if (archive.length !== size || sha256(archive) !== archiveHash)
            throw new Error(`${name} does not match the manifest`);

        const expected = new Map(Object.entries(manifest.files));
        // The tar `writeTar` makes of the manifest's files: a larger one is not this bundle.
        const limit = tarSize([...expected.values()].map(file => file.size));
        const entries = await gunzipAsync(archive, { maxOutputLength: limit }).then(readTar, (error: unknown) => {
            throw new Error(`${name} does not match the manifest: ${errorText(error)}`);
        });
        const staging = path.join(bundles, `.staging-${manifest.version}-${randomBytes(4).toString('hex')}`);

        try {
            for (const entry of entries) {
                const file = expected.get(entry.path);

                // Only the manifest's paths are written, and those are checked to stay inside the folder.
                if (!file || entry.data.length !== file.size || sha256(entry.data) !== file.sha256) {
                    throw new Error(`${entry.path} in ${name} does not match the manifest`);
                }

                expected.delete(entry.path);
                await mkdir(path.dirname(path.join(staging, entry.path)), { recursive: true });
                await writeFile(path.join(staging, entry.path), entry.data);
            }

            const [missing] = expected.keys();

            if (missing !== undefined) throw new Error(`${name} lacks ${missing}`);

            await writeFile(path.join(staging, MANIFEST_FILE), signed);
            await rm(target, { recursive: true, force: true });
            await renameWhenFree(staging, target);
        } finally {
            await rm(staging, { recursive: true, force: true });
        }
    }

    /** Bound the request and its body together, even if a fetch implementation ignores cancellation. */
    async function fetchBody(url: string, limit: number, timeout?: number, onChunk?: (length: number) => void) {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const download = (async () => {
            const response = await options.fetch(url, { signal: controller.signal });
            if (!response.ok || controller.signal.aborted) {
                void response.body?.cancel().catch(() => undefined);
                if (controller.signal.aborted) throw new Error(`Download timed out: ${url}`);
                return { ok: response.ok, status: response.status, body: new Uint8Array() };
            }
            const body = await readBody(response, limit, controller.signal, onChunk);
            return { ok: response.ok, status: response.status, body };
        })();
        if (timeout === undefined) return download;
        try {
            return await Promise.race([
                download,
                new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => {
                        controller.abort();
                        reject(new Error(`Download timed out: ${url}`));
                    }, timeout);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    /** The manifest of an installed bundle whose signature, compatibility, and every file's hash check out. */
    async function installed(version: number): Promise<BundleManifest | null> {
        const dir = path.join(bundles, String(version));

        try {
            const signed = await readFile(path.join(dir, MANIFEST_FILE), 'utf8');
            let manifest: BundleManifest | undefined;
            for (const key of trustedKeys) {
                try {
                    manifest = openManifest(signed, key);
                    break;
                } catch {
                    /* Try the other built-in channel key */
                }
            }
            if (!manifest) return null;

            if (manifest.version !== version || !compatible(manifest)) return null;

            const files = Object.entries(manifest.files);

            // An altered or half-deleted file would otherwise leave a blank window or a daemon that cannot start.
            for (let start = 0; start < files.length; start += HASHES_AT_ONCE) {
                const results = await Promise.all(
                    files.slice(start, start + HASHES_AT_ONCE).map(async ([file, expected]) => {
                        const bytes = await readFile(path.join(dir, file));

                        return bytes.length === expected.size && sha256(bytes) === expected.sha256;
                    })
                );

                if (results.includes(false)) return null;
            }

            return manifest;
        } catch {
            return null;
        }
    }

    function compatible(manifest: BundleManifest): boolean {
        return (
            manifest.version >= (options.minBundleVersion ?? 0) &&
            manifest.protocol === options.protocol &&
            !isVersionAheadOf(manifest.minShell, options.shellVersion)
        );
    }

    /**
     * Deletes the installed bundles nothing needs and abandoned copies. Kept: the current and previous choice, the running
     * bundle, the app's own copy, and the bundle of the running daemon, which still starts its MCP bridge and reads its
     * skills from its folder.
     */
    function prune(): Promise<void> {
        return exclusive(async () => {
            let daemon: number | undefined;

            try {
                daemon = await options.daemonVersion();
            } catch (error) {
                log(`Not deleting old bundles now: ${errorText(error)}`);

                return;
            }

            const state = await readState();
            const keep = new Set([state.current, state.previous, own.version, running.version, daemon].map(String));

            for (const entry of await readdir(bundles).catch(() => [] as string[])) {
                if (keep.has(entry)) continue;

                // Windows refuses to delete a file that is open; the next prune tries again.
                await rm(path.join(bundles, entry), { recursive: true, force: true }).catch((error: unknown) =>
                    log(`Could not delete ${entry}: ${errorText(error)}`)
                );
            }
        });
    }

    async function readState(): Promise<OtaState> {
        try {
            const state = JSON.parse(await readFile(path.join(updates, STATE_FILE), 'utf8')) as Partial<OtaState>;
            const version = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);

            return {
                current: version(state.current),
                previous: version(state.previous),
                unconfirmed: state.unconfirmed === true,
                announceOnLaunch: state.announceOnLaunch === true,
                rejected: Array.isArray(state.rejected) ? state.rejected.filter(Number.isSafeInteger) : [],
                proven: Array.isArray(state.proven) ? state.proven.filter(Number.isSafeInteger) : [],
                shell: typeof state.shell === 'string' ? state.shell : null,
                leftFeed: typeof state.leftFeed === 'string' ? state.leftFeed : null,
                tooOld: version(state.tooOld),
                belowOwn: version(state.belowOwn),
            };
        } catch {
            return NO_STATE;
        }
    }

    /** Writes what `change` makes of the state; one rename switches it, so a crash leaves the old state or the new one. */
    function changeState(change: (state: OtaState) => OtaState): Promise<void> {
        return stateTurn(async () => {
            const state = await readState();
            const next = change(state);

            if (next === state) return;

            const file = path.join(updates, STATE_FILE);

            await mkdir(updates, { recursive: true });
            await writeFile(`${file}.tmp`, JSON.stringify(next));
            await rename(`${file}.tmp`, file);
        });
    }

    /** Restarts into the installed bundle; nothing installed, nothing happens. */
    function restart(): void {
        if (installedVersion !== null) options.relaunch();
    }

    return {
        get enabled() {
            return enabled();
        },
        async setChannel(config: { publicKey: string; feed: string }): Promise<void> {
            generation++;
            await checking?.catch(() => undefined);
            const left = feed;
            publicKey = config.publicKey;
            feed = config.feed;
            installedVersion = null;
            if (left !== feed) {
                // Back on the channel the running bundle came from, there is nothing to go back to.
                await changeState(state => ({
                    ...state,
                    leftFeed: state.leftFeed === feed ? null : (state.leftFeed ?? left),
                    tooOld: null,
                }));
            }
            if (!onTrial) {
                await changeState(state =>
                    state.current === running.version || state.current === null
                        ? state
                        : {
                              ...state,
                              current: running.dir ? running.version : null,
                              previous: null,
                              unconfirmed: false,
                              announceOnLaunch: false,
                          }
                );
            }
        },
        choose,
        catchUp,
        bootstrap,
        watchReady,
        ready,
        daemonUp,
        daemonFailed,
        check,
        prune,
        restart,
        pending: () => installedVersion,
    };
}

/** Runs each piece of work it is given once the one before has settled. */
function oneAtATime() {
    let last: Promise<unknown> = Promise.resolve();

    return <T>(work: () => Promise<T>): Promise<T> => {
        const result = last.then(work);

        last = result.catch(() => undefined);

        return result;
    };
}

/** The body, refused past `limit` bytes, so a hostile host cannot exhaust memory with an endless one. */
async function readBody(
    response: Response,
    limit: number,
    signal: AbortSignal,
    onChunk?: (length: number) => void
): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let length = 0;
    if (!response.body) return Buffer.concat(chunks);
    const reader = response.body.getReader();
    const cancel = () => void reader.cancel().catch(() => undefined);
    signal.addEventListener('abort', cancel, { once: true });
    try {
        while (true) {
            const { value: chunk, done } = await reader.read();
            if (signal.aborted) throw new Error('Download timed out');
            if (done) break;
            length += chunk.length;
            if (length > limit) {
                cancel();
                throw new Error(`${response.url || 'A download'} is larger than ${limit} bytes`);
            }
            chunks.push(chunk);
            onChunk?.(chunk.length);
        }
    } finally {
        signal.removeEventListener('abort', cancel);
        reader.releaseLock();
    }

    return Buffer.concat(chunks);
}
