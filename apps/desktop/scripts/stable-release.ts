import { execFile } from 'node:child_process';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isVersionAheadOf } from '@clowdy/lib/semver';

import { mobileReleaseInputs } from '../../../scripts/mobile-release-inputs';
import {
    androidManifest,
    mobileReleaseTags,
    publishedBuildCode,
    testFlightManifest,
} from '../../mobile/scripts/release-channel';
import { parseManifest } from '../src/main/bundleManifest';
import { downloadAsset, listReleases } from './github';
import { desktopReleaseInputs, shellChangedSince } from './publish-ota';
import { newestShell, shellTag } from './release-shell';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const requests = '.clowdy/releases';
const desktopPackage = 'apps/desktop/package.json';
const lockfile = 'bun.lock';
const shaPattern = /^[a-f0-9]{40}$/;
const versionPattern = /^\d+\.\d+\.\d+$/;
const desktopLockEntry =
    /^( {4}"apps\/desktop": \{\n {6}"name": "@clowdy\/desktop",\n {6}"version": ")(\d+\.\d+\.\d+)(")/m;

export const CLOUD_DEPLOYED_TAG = 'cloud-deployed';
export const cloudReleaseInputs = [
    'apps/daemon',
    'apps/web',
    'packages',
    'package.json',
    'bun.lock',
    '.github/workflows/deploy-alpha-backend.yml',
];

type DesktopRelease = { kind: 'none' | 'ota' } | { kind: 'shell'; version: string };

interface ReleaseRequest {
    source: string;
    desktop: DesktopRelease;
    cloud?: boolean;
    android: boolean;
    ios: boolean;
    notes: string;
}

async function git(...args: string[]): Promise<string> {
    return (await run('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 })).stdout.trimEnd();
}

function validateSha(value: string | undefined, name: string): string {
    if (!value || !shaPattern.test(value)) throw new Error(`Expected a full commit SHA for ${name}`);
    return value;
}

async function output(values: Record<string, string | boolean>): Promise<void> {
    const lines = Object.entries(values)
        .map(([key, value]) => `${key}=${value}\n`)
        .join('');
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, lines);
    else console.log(lines.trimEnd());
}

export function desktopRelease(
    publishedShell: string | null,
    sourceVersion: string,
    shellChanged: boolean,
    desktopChanged: boolean
): DesktopRelease {
    if (!versionPattern.test(sourceVersion)) throw new Error(`Invalid desktop version ${sourceVersion}`);
    if (publishedShell === null) return { kind: 'shell', version: sourceVersion };
    if (isVersionAheadOf(publishedShell, sourceVersion)) {
        throw new Error(
            `The tested revision predates shell ${publishedShell}. Select a tested main revision that includes it.`
        );
    }
    if (shellChanged) {
        const [major, minor, patch] = publishedShell.split('.').map(Number);
        return { kind: 'shell', version: `${major}.${minor}.${patch + 1}` };
    }

    return { kind: desktopChanged ? 'ota' : 'none' };
}

function readRequest(text: string): ReleaseRequest {
    const request: ReleaseRequest = JSON.parse(text);
    validateSha(request.source, 'release source');
    const cloud = request.cloud ?? request.desktop.kind !== 'none';
    if (
        !['none', 'ota', 'shell'].includes(request.desktop.kind) ||
        (request.desktop.kind === 'shell' && !versionPattern.test(request.desktop.version)) ||
        (request.cloud !== undefined && typeof request.cloud !== 'boolean') ||
        typeof request.android !== 'boolean' ||
        typeof request.ios !== 'boolean' ||
        typeof request.notes !== 'string' ||
        (request.desktop.kind === 'none' && !cloud && !request.android && !request.ios)
    ) {
        throw new Error('Invalid Stable release changeset');
    }
    return request;
}

export function lockfileChangedBeyondDesktopVersion(from: string | undefined, to: string): boolean {
    if (from === undefined) return true;
    const normalize = (contents: string) => contents.replace(desktopLockEntry, '$10.0.0$3');
    return normalize(from) !== normalize(to);
}

async function changed(from: string | undefined, to: string, inputs: string[]): Promise<boolean> {
    return from === undefined || (await git('diff', '--name-only', from, to, '--', ...inputs)) !== '';
}

async function changedBeyondDesktopLockVersion(
    from: string | undefined,
    to: string,
    inputs: string[],
    cwd = root
): Promise<boolean> {
    if (from === undefined) return true;
    const runGit = (...args: string[]) =>
        run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }).then(res => res.stdout.trimEnd());
    const files = (await runGit('diff', '--name-only', from, to, '--', ...inputs)).split('\n').filter(Boolean);
    if (files.length === 0) return false;
    if (files.some(file => file !== lockfile)) return true;
    const [fromLock, toLock] = await Promise.all([
        runGit('show', `${from}:${lockfile}`).catch(() => undefined),
        runGit('show', `${to}:${lockfile}`),
    ]);
    return lockfileChangedBeyondDesktopVersion(fromLock, toLock);
}

export async function cloudSelection(
    desktopBase: string | undefined,
    source: string,
    cwd = root
): Promise<{ publish: boolean; explanation: string; baseline?: string }> {
    const runGit = (...args: string[]) =>
        run('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }).then(res => res.stdout.trimEnd());
    const deployed = await runGit('rev-parse', '--verify', '--quiet', `refs/tags/${CLOUD_DEPLOYED_TAG}^{commit}`).catch(
        () => undefined
    );
    if (deployed) {
        if (deployed === source) return { publish: false, explanation: 'Already deployed', baseline: deployed };
        const isAncestor = await runGit('merge-base', '--is-ancestor', deployed, source)
            .then(() => true)
            .catch(() => false);
        if (!isAncestor) {
            return { publish: false, explanation: 'Newer revision already deployed', baseline: deployed };
        }
    }
    const baseline = deployed ?? desktopBase;
    const publish = await changedBeyondDesktopLockVersion(baseline, source, cloudReleaseInputs, cwd);
    return { publish, explanation: publish ? 'Deploy to cloud.clowdy.app' : 'Inputs unchanged', baseline };
}

async function desktopBaseline(shell: string | null): Promise<string | undefined> {
    const manifest = await downloadAsset('ota', 'manifest.json');
    if (manifest) {
        const { version } = parseManifest(JSON.parse(manifest).body);
        // Stable OTA publishes a versioned server release at the same source commit.
        const serverTag = (await git('tag', '--list', `server-${version}`)).trim();
        if (serverTag) {
            const ota = await git('rev-parse', `${serverTag}^{commit}`);
            if (shell === null) return ota;
            const shellCommit = await git('rev-parse', `${shellTag(shell)}^{commit}`);
            const shellBuild = Number(await git('rev-list', '--count', shellCommit));
            if (version >= shellBuild) return ota;
        }
    }

    return shell === null ? undefined : git('rev-parse', `${shellTag(shell)}^{commit}`);
}

async function mobileSelection(
    history: string[],
    source: string,
    platform: 'android' | 'ios',
    enabled: boolean
): Promise<{ publish: boolean; explanation: string; baseline?: string }> {
    if (!enabled) return { publish: false, explanation: 'Publication disabled' };

    const asset = platform === 'android' ? androidManifest : testFlightManifest;
    const published = publishedBuildCode(await downloadAsset(mobileReleaseTags.stable, asset));
    if (published > history.length) throw new Error(`${platform} has a published build newer than the main history`);

    const buildCode = history.indexOf(source) + 1;
    const baseline = history[published - 1];
    if (buildCode === published) return { publish: false, explanation: 'Already published', baseline };
    if (buildCode < published) throw new Error(`${platform} already published a newer source revision`);

    const publish = await changedBeyondDesktopLockVersion(baseline, source, mobileReleaseInputs(platform));
    return { publish, explanation: publish ? 'Build and publish' : 'Inputs unchanged', baseline };
}

async function assertAncestor(source: string, target: string): Promise<void> {
    try {
        await git('merge-base', '--is-ancestor', source, target);
    } catch {
        throw new Error(`${source} is outside the release history of ${target}`);
    }
}

function updateVersion(contents: string, version: string): string {
    const json = JSON.parse(contents);
    return `${JSON.stringify({ ...json, version }, null, 4)}\n`;
}

function updateLockVersion(contents: string, from: string, to: string): string {
    if (desktopLockEntry.exec(contents)?.[2] !== from)
        throw new Error('Desktop package version does not match bun.lock');
    return contents.replace(desktopLockEntry, (_, prefix, _version, suffix) => `${prefix}${to}${suffix}`);
}

async function prepare(): Promise<void> {
    const source = validateSha(process.env.RELEASE_SOURCE, 'release source');
    const target = validateSha(process.env.GITHUB_SHA, 'main checkout');
    const automatic = process.env.RELEASE_AUTO === 'true';
    const history = (await git('rev-list', '--first-parent', '--reverse', target)).split('\n');
    if (!history.includes(source)) throw new Error('Select a commit from the first-parent history of main');
    const filename = `${requests}/${source}.json`;
    if (await git('ls-tree', '--name-only', target, filename)) {
        if (automatic) {
            if (process.env.GITHUB_STEP_SUMMARY) {
                await appendFile(
                    process.env.GITHUB_STEP_SUMMARY,
                    `Stable release for \`${source}\` is already approved on main.\n`
                );
            }
            await output({ changes: false, already_approved: true, request: filename });
            return;
        }
        throw new Error('This release changeset was already approved. Retry its failed jobs in GitHub Actions.');
    }

    const publishedShell = newestShell(await listReleases());
    const [desktopBase, android, ios, packageContents] = await Promise.all([
        desktopBaseline(publishedShell),
        mobileSelection(history, source, 'android', process.env.ANDROID_ENABLED === 'true'),
        mobileSelection(history, source, 'ios', process.env.IOS_ENABLED === 'true'),
        git('show', `${source}:${desktopPackage}`),
    ]);
    // A prior approved release may have created its build commit beside main's first-parent history.
    if (desktopBase) {
        const baseCommit = (
            await git(
                'diff-tree',
                '--no-commit-id',
                '--name-only',
                '--diff-filter=A',
                '-r',
                desktopBase,
                '--',
                requests
            )
        )
            .split('\n')
            .filter(Boolean);
        if (!history.includes(desktopBase) && baseCommit.length === 1) {
            await assertAncestor(readRequest(await git('show', `${desktopBase}:${baseCommit[0]}`)).source, source);
        } else {
            await assertAncestor(desktopBase, source);
        }
    }

    const sourceVersion: string = JSON.parse(packageContents).version;
    const shellChanged = publishedShell !== null && (await shellChangedSince(shellTag(publishedShell), root, source));
    if (shellChanged === undefined) throw new Error('The tag for the published shell is unavailable');
    const [desktopChanged, cloud] = await Promise.all([
        changed(desktopBase, source, desktopReleaseInputs),
        cloudSelection(desktopBase, source),
    ]);
    const desktop = desktopRelease(publishedShell, sourceVersion, shellChanged, desktopChanged);
    const hasChanges = desktop.kind !== 'none' || cloud.publish || android.publish || ios.publish;
    const desktopSummary =
        desktop.kind === 'shell'
            ? `New macOS and Windows installers (${desktop.version}), Stable OTA, and Linux packages`
            : desktop.kind === 'ota'
              ? `OTA for shell ${publishedShell}, and Linux packages`
              : 'Inputs unchanged';
    const summary =
        `Promote \`${source}\` from main to Stable.\n\n` +
        `| Target | Publication |\n| --- | --- |\n| Desktop and Linux | ${desktopSummary} |\n` +
        `| Cloud | ${cloud.explanation} |\n` +
        `| Android | ${android.explanation} |\n| iOS | ${ios.explanation} |\n`;
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
    await output({ changes: hasChanges, already_approved: false, request: filename });
    if (!hasChanges) return;

    const targets = [
        { publish: desktop.kind !== 'none', base: desktopBase, inputs: desktopReleaseInputs },
        { publish: cloud.publish, base: cloud.baseline, inputs: cloudReleaseInputs },
        { publish: android.publish, base: android.baseline, inputs: mobileReleaseInputs('android') },
        { publish: ios.publish, base: ios.baseline, inputs: mobileReleaseInputs('ios') },
    ];
    const logs = await Promise.all(
        targets
            .filter(target => target.publish)
            .map(({ base, inputs }) =>
                git(
                    'log',
                    '--no-merges',
                    '-20',
                    '--format=- %s (%h)',
                    source,
                    ...(base ? [`^${base}`] : []),
                    '--',
                    ...inputs
                )
            )
    );
    const notes = [...new Set(logs.flatMap(log => log.split('\n')).filter(Boolean))].slice(0, 25).join('\n');
    const request: ReleaseRequest = {
        source,
        desktop,
        cloud: cloud.publish,
        android: android.publish,
        ios: ios.publish,
        notes,
    };

    await git('checkout', '--detach', source);
    await mkdir(path.join(root, requests), { recursive: true });
    await writeFile(path.join(root, filename), `${JSON.stringify(request, null, 4)}\n`);
    if (desktop.kind === 'shell' && desktop.version !== sourceVersion) {
        await writeFile(path.join(root, desktopPackage), updateVersion(packageContents, desktop.version));
        const lock = await git('show', `${source}:${lockfile}`);
        await writeFile(path.join(root, lockfile), `${updateLockVersion(lock, sourceVersion, desktop.version)}\n`);
    }

    if (!process.env.RELEASE_PR_BODY) throw new Error('RELEASE_PR_BODY is required');
    await writeFile(
        process.env.RELEASE_PR_BODY,
        `${summary}\n## Changes\n\n${notes || 'No non-merge commit messages in this range.'}\n\n` +
            'Merge this pull request to publish the listed targets from the pinned source.\n'
    );
}

async function approved(): Promise<void> {
    const before = validateSha(process.env.RELEASE_BEFORE, 'previous main revision');
    const head = validateSha(process.env.GITHUB_SHA, 'approved main revision');
    const added = (await git('diff', '--name-only', '--diff-filter=A', before, head, '--', requests))
        .split('\n')
        .filter(Boolean);
    if (added.length === 0) {
        await output({ approved: false });
        return;
    }

    if (added.length !== 1) throw new Error('Approve one Stable release at a time');
    const [filename] = added;
    const requestText = await git('show', `${head}:${filename}`);
    const request = readRequest(requestText);
    if (filename !== `${requests}/${request.source}.json`)
        throw new Error('Release changeset filename does not match its source');
    const [base, commit, ...others] = (await git('show', '-s', '--format=%P', head)).split(' ');
    if (base !== before || !commit || others.length > 0) {
        throw new Error('Merge the Stable release PR with a merge commit to approve its changeset');
    }
    const parents = await git('show', '-s', '--format=%P', commit);
    if (parents !== request.source || (await git('show', `${commit}:${filename}`)) !== requestText) {
        throw new Error('The approved changeset must be a direct child of its pinned source');
    }

    const mainHistory = (await git('rev-list', '--first-parent', before)).split('\n');
    if (!mainHistory.includes(request.source))
        throw new Error('The approved source is outside the first-parent history of main');
    const files = (await git('diff', '--no-renames', '--name-only', request.source, commit)).split('\n');
    const valid = files.every(
        file =>
            file === filename || (request.desktop.kind === 'shell' && (file === desktopPackage || file === lockfile))
    );
    if (!valid) throw new Error('The approved commit changes more than release metadata and the desktop version');
    if (request.desktop.kind === 'shell') {
        const sourcePackage = JSON.parse(await git('show', `${request.source}:${desktopPackage}`));
        const buildPackage = JSON.parse(await git('show', `${commit}:${desktopPackage}`));
        if (
            buildPackage.version !== request.desktop.version ||
            JSON.stringify({ ...sourcePackage, version: request.desktop.version }) !== JSON.stringify(buildPackage)
        ) {
            throw new Error('The approved shell can change only the desktop package version');
        }
        const expectedLock = updateLockVersion(
            await git('show', `${request.source}:${lockfile}`),
            sourcePackage.version,
            request.desktop.version
        );
        if ((await git('show', `${commit}:${lockfile}`)) !== expectedLock) {
            throw new Error('The approved shell can change only the desktop version in bun.lock');
        }
    }

    const cloud = request.cloud ?? request.desktop.kind !== 'none';
    console.log(
        `Approved Stable release for ${request.source} (${request.desktop.kind}, Cloud: ${cloud}, Android: ${request.android}, iOS: ${request.ios})`
    );
    await output({
        approved: true,
        source: request.source,
        desktop_source: request.desktop.kind === 'shell' ? commit : request.source,
        desktop: request.desktop.kind,
        cloud,
        android: request.android,
        ios: request.ios,
    });
}

if (import.meta.main) {
    const command = process.argv[2];
    if (command === 'prepare') await prepare();
    else if (command === 'approved') await approved();
    else throw new Error('Use stable-release.ts prepare or approved');
}
