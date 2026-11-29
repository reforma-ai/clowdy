import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmodSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { conflict, unavailable } from '../errors';
import { parseSkillFile } from './frontmatter';

const exec = promisify(execFile);
const SKILLS_CLI = 'skills@1.9.0';
const MAX_FILES = 500;
const MAX_BYTES = 10 * 1024 * 1024;
const METADATA = '.clowdy-briefback.json';
const TREE_ID = /^[a-f0-9]{40}$/;
const FOLDER_HASH = /^[a-f0-9]{64}$/;
const API_URL = 'https://api.github.com/repos/reforma-ai/briefback';

export interface BriefbackStatus {
    copies: { exists: boolean; installed: boolean }[];
    fingerprint: string;
    backups: string[];
}

function maybeStat(path: string) {
    try {
        return lstatSync(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
}

/** Paths of the skill's own mode instructions. */
function references(content: string): string[] {
    return [...content.matchAll(/\]\((references\/[a-zA-Z0-9._/-]+)\)/g)].map(match => match[1]!);
}

/** Captures each entry and, for a linked skill directory, its resolved contents without following nested links. */
export function briefbackStatus(roots: readonly string[]): BriefbackStatus {
    const hash = createHash('sha256');
    const backups: string[] = [];
    const copies = roots.map(root => {
        let rootDirectory = false;
        try {
            rootDirectory = statSync(root).isDirectory();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (rootDirectory) {
            for (const name of readdirSync(root).sort()) {
                if (!name.startsWith('.briefback-install-')) continue;
                const folder = join(root, name);
                if (!maybeStat(folder)?.isDirectory()) continue;
                const backup = join(folder, 'backup');
                if (maybeStat(backup)) backups.push(backup);
            }
        }
        const target = join(root, 'briefback');
        const entry = maybeStat(target);
        hash.update(`${resolve(target)}\0`);
        function walk(path: string, relative: string): void {
            const stat = lstatSync(path);
            hash.update(`${relative}\0${stat.mode}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}\0`);
            if (stat.isDirectory()) {
                for (const name of readdirSync(path).sort()) walk(join(path, name), `${relative}/${name}`);
            }
        }
        let directory = entry?.isDirectory() ? target : undefined;
        if (entry) {
            walk(target, '');
            if (entry.isSymbolicLink()) {
                try {
                    const resolved = realpathSync(target);
                    hash.update(`resolved:${resolved}\0`);
                    const resolvedEntry = lstatSync(resolved);
                    if (resolvedEntry.isDirectory()) {
                        directory = resolved;
                        walk(resolved, 'linked');
                    } else {
                        hash.update('not-directory\0');
                    }
                } catch (error) {
                    if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? ''))
                        throw error;
                    hash.update('unresolved\0');
                }
            }
        } else hash.update('missing\0');
        let installed = false;
        if (directory) {
            const file = join(directory, 'SKILL.md');
            const skillFile = maybeStat(file);
            if (skillFile?.isFile()) {
                const content = readFileSync(file, 'utf8');
                installed =
                    parseSkillFile(content, 'briefback').ok &&
                    references(content).every(reference => {
                        const parts = reference.split('/');
                        if (parts.some(part => part === '..' || part === '.')) return false;
                        let path = directory;
                        return parts.every((part, index) => {
                            path = join(path, part);
                            const stat = maybeStat(path);
                            return index === parts.length - 1 ? !!stat?.isFile() : !!stat?.isDirectory();
                        });
                    });
            }
        }
        return { exists: !!entry, installed };
    });
    return { copies, fingerprint: hash.digest('hex'), backups };
}

/** Read only regular files from the checked-out skill, with bounded size and no symlink traversal. */
function sourceFiles(source: string): SkillFile[] {
    const result: SkillFile[] = [];
    let bytes = 0;
    function walk(path: string, relative: string): void {
        const stat = lstatSync(path);
        if (stat.isDirectory()) {
            for (const name of readdirSync(path).sort())
                walk(join(path, name), relative ? `${relative}/${name}` : name);
        } else if (stat.isFile()) {
            bytes += stat.size;
            if (++count > MAX_FILES || bytes > MAX_BYTES) throw new Error('Briefback skill is too large');
            result.push({ name: relative, data: readFileSync(path), mode: stat.mode & 0o777 });
        } else {
            throw new Error('Briefback skill contains an unsupported file');
        }
    }
    let count = 0;
    walk(source, '');
    const skill = result.find(file => file.name === 'SKILL.md');
    if (
        !skill ||
        !parseSkillFile(skill.data.toString('utf8'), 'briefback').ok ||
        !references(skill.data.toString('utf8')).every(reference => result.some(file => file.name === reference))
    ) {
        throw new Error('Briefback skill is invalid');
    }
    return result;
}

/** Git tree identity of the staged files, including executable bits. */
function gitTree(path: string): string {
    const entries = readdirSync(path).map(name => {
        const child = join(path, name);
        const stat = lstatSync(child);
        if (stat.isDirectory()) return { name, sort: `${name}/`, mode: '40000', hash: gitTree(child) };
        if (!stat.isFile()) throw new Error('Briefback skill contains an unsupported file');
        const data = readFileSync(child);
        const hash = createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
        return { name, sort: name, mode: stat.mode & 0o111 ? '100755' : '100644', hash };
    });
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.sort), Buffer.from(b.sort)));
    const data = Buffer.concat(
        entries.map(entry =>
            Buffer.concat([Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.hash, 'hex')])
        )
    );
    return createHash('sha1').update(`tree ${data.length}\0`).update(data).digest('hex');
}

/** skills 1.9.0 falls back to a normalized SHA-256 file hash when its Git tree lookup fails. */
function cliFolderHash(files: SkillFile[]): string {
    const hash = createHash('sha256');
    const included = files.filter(file => {
        const parts = file.name.split('/');
        return (
            !parts.includes('metadata.json') &&
            !parts.slice(0, -1).some(part => part === '.git' || part === '__pycache__' || part === '__pypackages__')
        );
    });
    included.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    for (const file of included) {
        const data = file.data.includes(0)
            ? file.data
            : Buffer.from(file.data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
        hash.update(file.name).update('\0').update(String(data.length)).update('\0').update(data);
    }
    return hash.digest('hex');
}

function matchesCliHash(folder: string, hash: string): boolean {
    const files = sourceFiles(folder);
    return TREE_ID.test(hash) ? gitTree(folder) === hash : FOLDER_HASH.test(hash) && cliFolderHash(files) === hash;
}

type SkillFile = { name: string; data: Buffer; mode?: number };

function contentHash(files: SkillFile[]): string {
    const hash = createHash('sha256');
    for (const file of files.filter(file => file.name !== METADATA)) {
        hash.update(`${Buffer.byteLength(file.name)}:${file.name}:${file.data.length}:`).update(file.data);
    }
    return hash.digest('hex');
}

type Identity = { tree: string; commit: string };
type Upstream = { tree: string; relationship: 'ahead' | 'identical' | 'behind' | 'diverged' };

function installedIdentity(roots: readonly string[]): Identity | undefined {
    if (!roots.length) return undefined;
    let identity: Identity | undefined;
    for (const root of roots) {
        const folder = join(root, 'briefback');
        const metadataFile = join(folder, METADATA);
        const stat = maybeStat(metadataFile);
        if (!stat?.isFile() || stat.size > 4096) return undefined;
        const metadata = JSON.parse(readFileSync(metadataFile, 'utf8')) as {
            version?: unknown;
            tree?: unknown;
            commit?: unknown;
            content?: unknown;
        };
        if (
            metadata.version !== 2 ||
            typeof metadata.tree !== 'string' ||
            !TREE_ID.test(metadata.tree) ||
            typeof metadata.commit !== 'string' ||
            !TREE_ID.test(metadata.commit) ||
            typeof metadata.content !== 'string' ||
            metadata.content !== contentHash(sourceFiles(realpathSync(folder)))
        )
            return undefined;
        if (identity && (identity.tree !== metadata.tree || identity.commit !== metadata.commit)) return undefined;
        identity = { tree: metadata.tree, commit: metadata.commit };
    }
    return identity;
}

/** A CLI lock is a claim, so both installed copies must match its tree. */
function cliIdentity(roots: readonly string[], overrideLock?: string): Identity | undefined {
    if (roots.length !== 2) return undefined;
    if (!overrideLock) {
        const expected = [join(homedir(), '.claude', 'skills'), join(homedir(), '.agents', 'skills')];
        if (roots.some((root, index) => resolve(root) !== resolve(expected[index]!))) return undefined;
        if (process.env.XDG_STATE_HOME && !isAbsolute(process.env.XDG_STATE_HOME)) return undefined;
    }
    const lock =
        overrideLock ??
        (process.env.XDG_STATE_HOME
            ? join(process.env.XDG_STATE_HOME, 'skills', '.skill-lock.json')
            : join(homedir(), '.agents', '.skill-lock.json'));
    const stat = maybeStat(lock);
    if (!stat?.isFile() || stat.size > 10 * 1024 * 1024) return undefined;
    const parsed = JSON.parse(readFileSync(lock, 'utf8'));
    const entry = parsed?.skills?.briefback;
    if (
        parsed?.version !== 3 ||
        !entry ||
        entry.sourceType !== 'github' ||
        ![
            'reforma-ai/briefback',
            'https://github.com/reforma-ai/briefback',
            'https://github.com/reforma-ai/briefback.git',
        ].includes(entry.source) ||
        (entry.sourceUrl !== undefined &&
            entry.sourceUrl !== 'https://github.com/reforma-ai/briefback.git' &&
            entry.sourceUrl !== 'https://github.com/reforma-ai/briefback') ||
        entry.skillPath !== 'skills/briefback/SKILL.md' ||
        typeof entry.commit !== 'string' ||
        !TREE_ID.test(entry.commit) ||
        typeof entry.skillFolderHash !== 'string' ||
        (!TREE_ID.test(entry.skillFolderHash) && !FOLDER_HASH.test(entry.skillFolderHash))
    )
        return undefined;
    const canonical = join(roots[1]!, 'briefback');
    if (!maybeStat(canonical)?.isDirectory()) return undefined;
    const claude = join(roots[0]!, 'briefback');
    const claudeStat = maybeStat(claude);
    if (
        !claudeStat ||
        (!claudeStat.isDirectory() &&
            !(claudeStat.isSymbolicLink() && realpathSync(claude) === realpathSync(canonical)))
    )
        return undefined;
    let tree: string | undefined;
    for (const path of [canonical, claude]) {
        const directory = realpathSync(path);
        if (!matchesCliHash(directory, entry.skillFolderHash)) return undefined;
        const actual = gitTree(directory);
        if (tree && tree !== actual) return undefined;
        tree = actual;
    }
    return tree ? { tree, commit: entry.commit } : undefined;
}

/** Verify against the exact commit with Git when GitHub's API is unavailable. */
async function gitIdentity(commit: string, latest: boolean): Promise<Identity | Upstream | undefined> {
    const temp = mkdtempSync(join(tmpdir(), 'clowdy-briefback-verify-'));
    const env = {
        PATH: process.env.PATH,
        HOME: temp,
        USERPROFILE: temp,
        TMP: temp,
        TEMP: temp,
        SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
        WINDIR: process.env.WINDIR,
        PATHEXT: process.env.PATHEXT,
        ComSpec: process.env.ComSpec ?? process.env.COMSPEC,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
    };
    const git = (args: string[]) => exec('git', args, { env, timeout: 30000, maxBuffer: 1024 * 1024 });
    try {
        await git(['init', '--bare', temp]);
        const repo = ['-C', temp, '-c', 'protocol.file.allow=never'];
        await git([
            ...repo,
            'fetch',
            '--depth',
            latest ? '500' : '1',
            '--',
            'https://github.com/reforma-ai/briefback.git',
            latest ? 'main' : commit,
        ]);
        const head = (await git([...repo, 'rev-parse', 'FETCH_HEAD'])).stdout.trim();
        if (!TREE_ID.test(head)) return undefined;
        if (latest && head !== commit) {
            await git([...repo, 'fetch', '--depth', '1', '--', 'https://github.com/reforma-ai/briefback.git', commit]);
            await git([...repo, 'merge-base', '--is-ancestor', commit, head]);
        }
        const tree = (await git([...repo, 'rev-parse', `${head}:skills/briefback`])).stdout.trim();
        if (!TREE_ID.test(tree)) return undefined;
        return latest ? { tree, relationship: head === commit ? 'identical' : 'ahead' } : { tree, commit: head };
    } catch {
        return undefined;
    } finally {
        rmSync(temp, { recursive: true, force: true });
    }
}

async function treeAtCommit(commit: string): Promise<string | undefined> {
    try {
        const response = await fetch(`${API_URL}/contents/skills?ref=${commit}`, {
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Clowdy' },
            signal: AbortSignal.timeout(8000),
        });
        if (response.ok) {
            const entries: unknown = await response.json();
            if (Array.isArray(entries)) {
                const entry = entries.find(item => item?.path === 'skills/briefback' && item.type === 'dir');
                if (typeof entry?.sha === 'string' && TREE_ID.test(entry.sha)) return entry.sha;
            }
        }
    } catch {
        /* Try the Git transport below. */
    }
    const identity = await gitIdentity(commit, false);
    return identity && 'commit' in identity && identity.commit === commit ? identity.tree : undefined;
}

/** Compare with the recorded commit first; a different tree alone could be a rollback. */
async function upstreamTree(commit: string): Promise<Upstream | undefined> {
    try {
        const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Clowdy' };
        const latest = await fetch(`${API_URL}/commits/main`, { headers, signal: AbortSignal.timeout(8000) });
        if (!latest.ok) return undefined;
        const head = ((await latest.json()) as { sha?: unknown }).sha;
        if (typeof head !== 'string' || !TREE_ID.test(head)) return undefined;
        const response = await fetch(`${API_URL}/compare/${commit}...${head}`, {
            headers,
            signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) return undefined;
        const comparison = (await response.json()) as {
            status?: unknown;
            base_commit?: { sha?: unknown };
            merge_base_commit?: { sha?: unknown };
        };
        const relationship = comparison.status;
        if (
            (relationship !== 'ahead' && relationship !== 'identical') ||
            (relationship === 'identical' && head !== commit) ||
            (relationship === 'ahead' && head === commit) ||
            comparison.base_commit?.sha !== commit ||
            comparison.merge_base_commit?.sha !== commit
        )
            return undefined;
        const contents = await fetch(`${API_URL}/contents/skills?ref=${head}`, {
            headers,
            signal: AbortSignal.timeout(8000),
        });
        if (!contents.ok) return undefined;
        const entries: unknown = await contents.json();
        if (!Array.isArray(entries)) return undefined;
        const entry = entries.find(
            (item: unknown) =>
                typeof item === 'object' && item !== null && 'path' in item && item.path === 'skills/briefback'
        );
        if (!entry || entry.type !== 'dir' || typeof entry.sha !== 'string' || !TREE_ID.test(entry.sha))
            return undefined;
        return { tree: entry.sha, relationship };
    } catch {
        return undefined;
    }
}

/** Unknown covers external, incomplete or edited copies, divergent history and unavailable upstream information. */
export async function checkBriefbackUpdate(
    roots: readonly string[],
    fingerprint: string,
    options: {
        upstream?: (commit: string) => Promise<Upstream | undefined>;
        lockPath?: string;
        recordedTree?: (commit: string) => Promise<string | undefined>;
    } = {}
): Promise<'up-to-date' | 'update-available' | 'unknown'> {
    try {
        if (briefbackStatus(roots).fingerprint !== fingerprint) return 'unknown';
        const clowdyIdentity = installedIdentity(roots);
        const identity = clowdyIdentity ?? cliIdentity(roots, options.lockPath);
        if (!identity) return 'unknown';
        if (!clowdyIdentity && (await (options.recordedTree ?? treeAtCommit)(identity.commit)) !== identity.tree)
            return 'unknown';
        const remote = options.upstream
            ? await options.upstream(identity.commit)
            : ((await upstreamTree(identity.commit)) ??
              ((await gitIdentity(identity.commit, true)) as Upstream | undefined));
        const after = clowdyIdentity ? installedIdentity(roots) : cliIdentity(roots, options.lockPath);
        if (
            !remote ||
            !TREE_ID.test(remote.tree) ||
            !after ||
            after.tree !== identity.tree ||
            after.commit !== identity.commit ||
            briefbackStatus(roots).fingerprint !== fingerprint
        )
            return 'unknown';
        if (remote.relationship !== 'ahead' && remote.relationship !== 'identical') return 'unknown';
        if (remote.tree === identity.tree) return 'up-to-date';
        return remote.relationship === 'ahead' ? 'update-available' : 'unknown';
    } catch {
        return 'unknown';
    }
}

type InstallOptions = {
    source?: string;
    treeId?: string;
    commitId?: string;
    onCopyInstalled?: (index: number) => void;
    runCli?: (home: string) => Promise<void>;
    testHome?: string;
    recordedTree?: (commit: string) => Promise<string | undefined>;
};

let queue = Promise.resolve();

/**
 * Installs the skill for each engine. The fingerprint is the state shown to the person when they confirmed
 * replacement (or the empty state immediately before an install); stale confirmations cannot replace a new copy.
 * A local source is injectable for tests, never supplied by the HTTP caller.
 */
export function installBriefback(
    roots: readonly string[],
    fingerprint: string,
    options: InstallOptions = {}
): Promise<BriefbackStatus> {
    const run = queue.then(() => install(roots, fingerprint, options));
    queue = run.then(
        () => undefined,
        () => undefined
    );
    return run;
}

async function install(
    roots: readonly string[],
    fingerprint: string,
    options: InstallOptions
): Promise<BriefbackStatus> {
    if (!roots.length || new Set(roots.map(root => resolve(root))).size !== roots.length) {
        throw new Error('Invalid skill folders');
    }
    const observed = briefbackStatus(roots);
    if (observed.backups.length) throw conflict('Move retained Briefback backups to a safe place before installing');
    if (observed.fingerprint !== fingerprint) throw conflict('Skill folders changed; review them again');
    let download: string | undefined;
    const work: {
        root: string;
        temp: string;
        target: string;
        backedUp: boolean;
        created: boolean;
        createdFingerprint?: string;
    }[] = [];
    let complete = false;
    try {
        let source = options.source;
        let treeId = options.treeId;
        let commitId = options.commitId;
        let lockPath: string | undefined;
        let lockSnapshot: Buffer | undefined;
        let stagedLock: Record<string, unknown> | undefined;
        let preserveClaudeLink = false;
        if (!source) {
            const home = options.testHome ?? homedir();
            const expectedRoots = [join(home, '.claude', 'skills'), join(home, '.agents', 'skills')];
            if (roots.some((root, index) => resolve(root) !== resolve(expectedRoots[index]!)))
                throw unavailable('Custom skill folders are not supported for Briefback installation');
            const canonical = join(roots[1]!, 'briefback');
            const claude = join(roots[0]!, 'briefback');
            if (maybeStat(canonical)?.isSymbolicLink()) throw conflict('Agents Briefback is a symlink');
            if (maybeStat(claude)?.isSymbolicLink()) {
                try {
                    preserveClaudeLink = realpathSync(claude) === realpathSync(canonical);
                } catch {
                    preserveClaudeLink = false;
                }
                if (!preserveClaudeLink) throw conflict('Claude Briefback points outside the Agents copy');
            }
            if (process.env.XDG_STATE_HOME && !isAbsolute(process.env.XDG_STATE_HOME))
                throw conflict('Skills state folder must be absolute');
            lockPath = process.env.XDG_STATE_HOME
                ? join(process.env.XDG_STATE_HOME, 'skills', '.skill-lock.json')
                : join(home, '.agents', '.skill-lock.json');
            const existing = maybeStat(lockPath);
            if (existing && (!existing.isFile() || existing.size > 10 * 1024 * 1024))
                throw conflict('Skills lock cannot be safely updated');
            lockSnapshot = existing ? readFileSync(lockPath) : undefined;
            let original: Record<string, unknown> = { version: 3, skills: {}, dismissed: {} };
            if (lockSnapshot) {
                try {
                    original = JSON.parse(lockSnapshot.toString('utf8'));
                    if (
                        original.version !== 3 ||
                        !original.skills ||
                        typeof original.skills !== 'object' ||
                        Array.isArray(original.skills)
                    )
                        throw new Error('Invalid lock');
                } catch {
                    throw conflict('Skills lock cannot be safely updated');
                }
            }
            const previous = (original.skills as Record<string, unknown>).briefback;
            if (
                previous &&
                (typeof previous !== 'object' ||
                    Array.isArray(previous) ||
                    ![
                        'reforma-ai/briefback',
                        'https://github.com/reforma-ai/briefback',
                        'https://github.com/reforma-ai/briefback.git',
                    ].includes(String((previous as Record<string, unknown>).source)))
            )
                throw conflict('Skills lock contains a different Briefback source');
            download = mkdtempSync(join(tmpdir(), 'clowdy-briefback-download-'));
            const env = {
                PATH: process.env.PATH,
                SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
                WINDIR: process.env.WINDIR,
                TEMP: download,
                TMP: download,
                PATHEXT: process.env.PATHEXT,
                ComSpec: process.env.ComSpec ?? process.env.COMSPEC,
                HOME: download,
                USERPROFILE: download,
                XDG_CONFIG_HOME: join(download, 'config'),
                XDG_CACHE_HOME: join(download, 'cache'),
                XDG_DATA_HOME: join(download, 'data'),
                XDG_STATE_HOME: join(download, 'state'),
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_TERMINAL_PROMPT: '0',
                DO_NOT_TRACK: '1',
                DISABLE_TELEMETRY: '1',
            };
            if (options.runCli) await options.runCli(download);
            else
                await exec(
                    process.execPath,
                    [
                        'x',
                        '--bun',
                        SKILLS_CLI,
                        'add',
                        'reforma-ai/briefback',
                        '--skill',
                        'briefback',
                        '-g',
                        '-a',
                        'claude-code',
                        '-a',
                        'codex',
                        '-y',
                    ],
                    {
                        env,
                        cwd: download,
                        timeout: 120_000,
                        maxBuffer: 1024 * 1024,
                    }
                );
            const generated = JSON.parse(readFileSync(join(download, 'state', 'skills', '.skill-lock.json'), 'utf8'));
            const entry = generated?.skills?.briefback;
            if (
                generated?.version !== 3 ||
                !entry ||
                entry.source !== 'reforma-ai/briefback' ||
                typeof entry.commit !== 'string' ||
                !TREE_ID.test(entry.commit) ||
                typeof entry.skillFolderHash !== 'string' ||
                (!TREE_ID.test(entry.skillFolderHash) && !FOLDER_HASH.test(entry.skillFolderHash))
            )
                throw new Error('Could not identify Briefback source');
            const stagedSource = join(download, '.agents', 'skills', 'briefback');
            if (!matchesCliHash(stagedSource, entry.skillFolderHash))
                throw new Error('Briefback source and lock do not match');
            treeId = gitTree(stagedSource);
            if ((await (options.recordedTree ?? treeAtCommit)(entry.commit)) !== treeId)
                throw new Error('Briefback commit and lock do not match');
            commitId = entry.commit;
            stagedLock = {
                ...original,
                skills: {
                    ...(original.skills as Record<string, unknown>),
                    briefback: treeId ? { ...entry, skillFolderHash: treeId } : entry,
                },
            };
            source = stagedSource;
        }
        const files = sourceFiles(source);
        if (files.some(file => file.name === METADATA)) throw new Error('Briefback source contains reserved metadata');
        if (treeId && commitId) {
            if (!TREE_ID.test(treeId) || !TREE_ID.test(commitId)) throw new Error('Invalid Briefback source identity');
            const metadata = { version: 2, tree: treeId, commit: commitId, content: contentHash(files) };
            files.push({ name: METADATA, data: Buffer.from(JSON.stringify(metadata)) });
        }
        for (const root of roots) {
            mkdirSync(root, { recursive: true });
            if (!statSync(root).isDirectory()) throw new Error('Skill folder is not a directory');
        }
        if (new Set(roots.map(root => realpathSync(root))).size !== roots.length)
            throw new Error('Duplicate skill folders');
        for (const [index, root] of roots.entries()) {
            if (preserveClaudeLink && index === 0) continue;
            const temp = mkdtempSync(join(root, '.briefback-install-'));
            const item: (typeof work)[number] = {
                root,
                temp,
                target: join(root, 'briefback'),
                backedUp: false,
                created: false,
            };
            work.push(item);
            for (const file of files) {
                const dest = join(temp, 'staged', file.name);
                mkdirSync(dirname(dest), { recursive: true });
                writeFileSync(dest, file.data, { flag: 'wx', mode: file.mode });
            }
        }
        if (briefbackStatus(roots).backups.length)
            throw conflict('Move retained Briefback backups to a safe place before installing');
        const checks = roots.map(root => briefbackStatus([root]).fingerprint);
        if (briefbackStatus(roots).fingerprint !== fingerprint)
            throw conflict('Skill folders changed; review them again');
        for (const item of work) {
            const index = roots.indexOf(item.root);
            if (briefbackStatus([item.root]).fingerprint !== checks[index]) {
                throw conflict('Skill folders changed; review them again');
            }
            if (observed.copies[index]?.exists) {
                renameSync(item.target, join(item.temp, 'backup'));
                item.backedUp = true;
            }
            // mkdir is exclusive: a copy appearing since confirmation is never replaced.
            mkdirSync(item.target);
            item.created = true;
            item.createdFingerprint = briefbackStatus([item.root]).fingerprint;
            for (const name of readdirSync(join(item.temp, 'staged'))) {
                renameSync(join(item.temp, 'staged', name), join(item.target, name));
                item.createdFingerprint = briefbackStatus([item.root]).fingerprint;
            }
            options.onCopyInstalled?.(index);
        }
        const result = briefbackStatus(roots);
        if (!result.copies.every(copy => copy.installed)) throw new Error('Installed skill could not be verified');
        if (lockPath && stagedLock) {
            mkdirSync(dirname(lockPath), { recursive: true });
            const lockTemp = mkdtempSync(join(dirname(lockPath), '.briefback-lock-'));
            try {
                const staged = join(lockTemp, 'lock.json');
                writeFileSync(staged, JSON.stringify(stagedLock, null, 2), { flag: 'wx' });
                if (lockSnapshot) chmodSync(staged, (maybeStat(lockPath)?.mode ?? 0o600) & 0o777);
                const current = maybeStat(lockPath);
                if (
                    (current && !current.isFile()) ||
                    !!current !== !!lockSnapshot ||
                    (current && lockSnapshot && !readFileSync(lockPath).equals(lockSnapshot))
                )
                    throw conflict('Skills lock changed; try again');
                renameSync(staged, lockPath);
            } finally {
                // Cleanup must not roll back installed files after publishing the lock.
                try {
                    rmSync(lockTemp, { recursive: true, force: true });
                } catch {}
            }
        }
        complete = true;
        return {
            ...result,
            backups: result.backups.filter(path => !work.some(item => join(item.temp, 'backup') === path)),
        };
    } catch (error) {
        // Move our incomplete copies aside, then restore originals. Never delete a backup if restoration fails.
        const failures: string[] = [];
        for (const item of work.toReversed()) {
            try {
                if (item.created) {
                    if (briefbackStatus([item.root]).fingerprint !== item.createdFingerprint)
                        throw new Error('Installed skill was changed');
                    renameSync(item.target, join(item.temp, 'failed'));
                }
                if (item.backedUp) {
                    if (maybeStat(item.target)) throw new Error('Skill folder is occupied');
                    renameSync(join(item.temp, 'backup'), item.target);
                }
            } catch {
                failures.push(item.temp);
            }
        }
        if (failures.length)
            throw unavailable(`Could not restore skill folders; any backups are kept in ${failures.join(', ')}`);
        throw error;
    } finally {
        if (download) rmSync(download, { recursive: true, force: true });
        // When rollback fails, retain all temporary folders so backups are never lost.
        if (complete || work.every(item => !maybeStat(join(item.temp, 'backup')))) {
            for (const item of work) rmSync(item.temp, { recursive: true, force: true });
        }
    }
}
