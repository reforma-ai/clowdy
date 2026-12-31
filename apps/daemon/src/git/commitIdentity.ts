import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse } from 'node:path';

import { actingMember } from '../actor';
import { conflict, invalid } from '../errors';
import { accessProblemOf, LOGIN } from '../github/api';
import { inheritedEnv } from '../process/env';
import { gitProfile } from './memberIdentity';

import type { Database } from 'bun:sqlite';
import type { GitIdentity, GitIdentitySetup, GitIdentitySource } from '@clowdy/protocol';
import type { MemberProfile } from '../db/memberProfiles';
import type { GitHubApi } from '../github/api';

const KEY = 'gitIdentityFallback';

/** How often the accounts are asked at most: every write and every run of a machine without an identity would ask again. */
const RETRY_MS = 60_000;

/** How long a write waits for the accounts. */
const WAIT_MS = 5000;

const GIT_TIMEOUT_MS = 10_000;

/** Git's words for a commit it has no name or email for, as they start a line: a server's (`remote: ...`) are about something else. */
const NO_IDENTITY =
    /^(?:(?:Author|Committer) identity unknown|fatal: (?:empty ident name|no (?:name|email) was given|unable to auto-detect email address))/m;

/** The refusal of a commit that nobody can be named in, or nothing when git failed for another reason. Only the owner of the device can name somebody, so only they are offered to. */
export function missingIdentity(text: string) {
    if (!NO_IDENTITY.test(text)) return undefined;
    if (actingMember())
        return conflict(
            'Git on this device has no name and email for commits. Ask the owner of the device to add them.',
            undefined,
            { key: 'daemon_git_no_commit_author_member' }
        );

    return conflict(
        'Git has no name and email for your commits. Add them in Settings > Source control.',
        { reason: 'commit_author_missing' },
        { key: 'daemon_git_no_commit_author' }
    );
}

/**
 * Where the stand-in configuration of a daemon is. Root's is outside its private folders: a program that root's agent starts as another user inherits the variable, and git stops at a system
 * configuration it may not read.
 */
export function standInFile(dataDir: string): string {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || !existsSync('/run'))
        return join(dataDir, 'git-author', 'gitconfig');

    return join('/run', `clowdy-git-${createHash('sha256').update(dataDir).digest('hex').slice(0, 16)}`, 'gitconfig');
}

type Account = Exclude<GitIdentitySource, 'git'>;
type Known = Partial<Record<Account, MemberProfile>>;

export interface CommitIdentityOptions {
    db: Database;
    /** The configuration file git gets from here (`standInFile`). */
    file: string;
    github: Pick<GitHubApi, 'account'>;
    /** The Clowdy account the machine belongs to: `null` for none, `undefined` when it cannot be asked now. */
    account?: () => Promise<MemberProfile | null | undefined>;
    now?: () => number;
    waitMs?: number;
}

/**
 * Who the owner of the machine is in the commits made there. Where git's own configuration says nobody, which is how a new server starts, git gets the connected GitHub account, else the
 * owner's Clowdy account, in a file that stands in for the system's configuration and includes the real one (`GIT_CONFIG_SYSTEM`, git 2.32 and newer). That is the lowest level git reads, so whatever
 * a repository or the person's own configuration says wins by itself, also when it is set while an agent runs. Nothing is written to their configuration until they save an author themselves
 * (`save`). What the accounts said last is kept, so a run that starts offline still has it.
 */
export class CommitIdentity {
    readonly #db: Database;
    readonly #file: string;
    readonly #github: Pick<GitHubApi, 'account'>;
    readonly #now: () => number;
    readonly #waitMs: number;
    /** Outside every repository, so git answers for the machine. */
    readonly #outside = parse(homedir()).root;
    account: CommitIdentityOptions['account'];
    #refreshing?: Promise<void>;
    #askedAt = Number.NEGATIVE_INFINITY;
    /** Goes up when an account may have changed, so an answer about the one before is not kept. */
    #generation = 0;
    /** Whether what is known of GitHub is what it said of the connection there is now. */
    #settled: boolean;
    #hasGit = false;

    constructor({ db, file, github, account, now = Date.now, waitMs = WAIT_MS }: CommitIdentityOptions) {
        this.#db = db;
        this.#file = file;
        this.#github = github;
        this.account = account;
        this.#now = now;
        this.#waitMs = waitMs;
        this.#settled = this.#known().github !== undefined;
    }

    /** What git needs on top, for a write or for a whole run: nothing when the machine has an identity. What the accounts say later is in the file by the time a run commits. */
    env(): Record<string, string> {
        if (this.#own()) return {};
        void this.refresh();
        try {
            this.#write();
        } catch {
            // What was written before still serves. Without it git says itself that it knows nobody.
            if (!existsSync(this.#file)) return {};
        }

        return { GIT_CONFIG_SYSTEM: this.#file, GIT_CONFIG_NOSYSTEM: '0' };
    }

    /** `env` for a write, which waits a little for the accounts unless GitHub's is known: the Clowdy account can be another one by now. */
    async envForWrite(): Promise<Record<string, string>> {
        const env = this.env();
        if (env.GIT_CONFIG_SYSTEM !== undefined && !(this.#settled && this.#known().github))
            await this.#within(this.refresh());

        return env;
    }

    /** Reads the accounts ahead of the first commit that needs them, on a machine where git has no identity. */
    prepare(): void {
        if (!this.#own()) void this.refresh();
    }

    /** The GitHub connection may be another one now. What was read stays until GitHub answers, so a sign-in that is only started changes nothing. */
    gitHubChanged(): void {
        this.#settled = false;
        this.accountsChanged();
    }

    /** The machine may belong to another account now: what was asked before does not count. */
    accountsChanged(): void {
        this.#generation++;
        this.#askedAt = Number.NEGATIVE_INFINITY;
        this.prepare();
    }

    /** Asks the accounts, at most once a minute. Never rejects: what could not be read stays as it was. */
    refresh(): Promise<void> {
        if (this.#refreshing) return this.#refreshing;
        if (this.#now() - this.#askedAt < RETRY_MS) return Promise.resolve();
        this.#refreshing = this.#ask()
            // The database is closed when the daemon stops meanwhile.
            .catch(() => undefined)
            .finally(() => {
                this.#refreshing = undefined;
            });

        return this.#refreshing;
    }

    async read(): Promise<GitIdentitySetup> {
        const own = this.#own();
        if (own) return { identity: own, source: 'git' };
        await this.#within(this.refresh());
        const identity = this.#ident(this.env());

        return identity ? { identity, source: this.#fallback()?.source ?? 'git' } : {};
    }

    /** Sets the author in git's configuration of the account the daemon runs as, for every repository that names none of its own. */
    async save(request: GitIdentity): Promise<GitIdentitySetup> {
        const name = request.name.trim();
        const email = request.email.trim();
        const profile = gitProfile({ name, email });
        if (profile?.email !== email)
            throw invalid('Enter a valid email address', undefined, { key: 'daemon_git_author_email_invalid' });
        if (profile.name !== name || name.startsWith('-'))
            throw invalid('Enter a name Git can use', undefined, { key: 'daemon_git_author_name_invalid' });

        for (const [key, value] of [
            ['user.name', name],
            ['user.email', email],
        ] as const) {
            this.#handBack();
            const set = this.#git(['config', '--global', '--replace-all', key, value]);
            if (!set.ok) throw conflict(set.stderr.split('\n')[0] || 'Git did not save the author');
        }

        return this.read();
    }

    /** Who git itself says commits on the machine, when it has both an author and a committer. */
    #own(): GitIdentity | undefined {
        return this.#ident({});
    }

    /** The author git names with `env`, never one it made up from the account and the host. */
    #ident(env: Record<string, string>): GitIdentity | undefined {
        const [author, committer] = ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map(ident => {
            const said = this.#git(['-c', 'user.useConfigOnly=true', 'var', ident], env);
            const [, name, email] = (said.ok && /^(.*) <(.*)> \d+ [+-]\d{4}$/.exec(said.stdout.trim())) || [];

            return name && email ? { name, email } : undefined;
        });

        return committer && author;
    }

    #git(args: string[], env: Record<string, string> = {}) {
        if (!this.#canRunGit()) return { ok: false, stdout: '', stderr: 'git is not installed' };
        const { GIT_CONFIG_SYSTEM: system, ...inherited } = inheritedEnv();
        // A daemon started by an agent of its own has the stand-in already, which is not what the machine says.
        const base = {
            ...inherited,
            ...(system !== undefined && system !== this.#file && { GIT_CONFIG_SYSTEM: system }),
        };
        try {
            const run = Bun.spawnSync(['git', ...args], {
                cwd: this.#outside,
                stdout: 'pipe',
                stderr: 'pipe',
                env: { ...base, GIT_TERMINAL_PROMPT: '0', ...env },
                timeout: GIT_TIMEOUT_MS,
                killSignal: 'SIGKILL',
            });

            return { ok: run.exitCode === 0, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
        } catch {
            return { ok: false, stdout: '', stderr: 'git is not installed or not on PATH' };
        }
    }

    /** On macOS `/usr/bin/git` is a stub until the command line tools are there, and running it opens the system's install window. */
    #canRunGit(): boolean {
        if (this.#hasGit || process.platform !== 'darwin' || Bun.which('git') !== '/usr/bin/git') return true;
        this.#hasGit = Bun.spawnSync(['/usr/bin/xcode-select', '-p'], { stdout: 'ignore', stderr: 'ignore' }).success;

        return this.#hasGit;
    }

    /** What a program wrote with `git config --system` in a run (`git lfs install --system` does) goes to the system's own configuration, where it was meant to be. */
    #handBack(): void {
        const listed =
            existsSync(this.#file) && this.#git(['config', '--file', this.#file, '--no-includes', '--list', '-z']);
        if (!listed || !listed.ok) return;
        const own = new Set(['user.name', 'user.email', 'include.path']);
        const seen = new Set<string>();
        for (const entry of listed.stdout.split('\0')) {
            const [key = '', ...value] = entry.split('\n');
            if (key === '' || own.has(key)) continue;
            this.#git(['config', '--system', seen.has(key) ? '--add' : '--replace-all', key, value.join('\n')]);
            seen.add(key);
        }
    }

    /** Writes the file when it does not say what is known now. An agent that runs reads it at its next commit. */
    #write(): void {
        try {
            if (readFileSync(this.#file, 'utf8') === this.#text()) return;
        } catch {
            // It is not there yet.
        }
        this.#handBack();
        const folder = dirname(this.#file);
        const temp = `${this.#file}.${randomUUID()}`;
        try {
            if (!existsSync(folder)) {
                mkdirSync(folder, { recursive: true });
                chmodSync(folder, 0o755);
            }
            writeFileSync(temp, this.#text());
            chmodSync(temp, 0o644);
            renameSync(temp, this.#file);
        } finally {
            rmSync(temp, { force: true });
        }
    }

    #text(): string {
        const user = this.#fallback()?.profile;
        const system = this.#systemConfig();
        // Git reads `EMAIL` below every configuration, so an account's email here would hide it.
        const email = gitProfile({ email: process.env.EMAIL })?.email ?? user?.email;

        return [
            '# Written by Clowdy for the commits of a device where Git has no name and email. Change them in Settings > Source control',
            '[user]',
            ...(user ? [`\tname = ${quoted(user.name)}`] : []),
            ...(email ? [`\temail = ${quoted(email)}`] : []),
            ...(system ? ['[include]', `\tpath = ${quoted(system)}`] : []),
            '',
        ].join('\n');
    }

    /** The system's configuration file this one stands in for, or nothing when there is none or the environment turns it off. */
    #systemConfig(): string | undefined {
        if (/^(?:1|true|yes|on)$/i.test(process.env.GIT_CONFIG_NOSYSTEM ?? '')) return undefined;
        const listed = this.#git(['config', '--system', '--list', '--show-origin', '-z']);

        return listed.ok ? /^file:([^\0]+)\0/.exec(listed.stdout)?.[1] : undefined;
    }

    async #within(work: Promise<void>): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            work,
            new Promise<void>(done => {
                timer = setTimeout(done, this.#waitMs);
            }),
        ]);
        clearTimeout(timer);
    }

    #known(): Known {
        const row = this.#db
            .query<{ value: string }, [string]>('SELECT value FROM app_settings WHERE key = ?')
            .get(KEY);
        try {
            return row ? (JSON.parse(row.value) as Known) : {};
        } catch {
            return {};
        }
    }

    #fallback(): { source: Account; profile: MemberProfile } | undefined {
        const known = this.#known();
        for (const source of ['github', 'clowdy'] as const) {
            const profile = gitProfile(known[source]);
            if (profile) return { source, profile };
        }

        return undefined;
    }

    #keep(source: Account, profile: MemberProfile | null): void {
        const { [source]: _before, ...rest } = this.#known();
        this.#db
            .query(
                'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
            )
            .run(KEY, JSON.stringify({ ...rest, ...(profile && { [source]: profile }) }));
    }

    async #ask(): Promise<void> {
        let generation: number;
        do {
            generation = this.#generation;
            this.#askedAt = this.#now();
            await Promise.all([this.#readGitHub(), this.#readAccount()]);
        } while (generation !== this.#generation);
        if (!this.#own()) this.#write();
    }

    async #readGitHub(): Promise<void> {
        const generation = this.#generation;
        const settle = (profile: MemberProfile | null) => {
            if (generation !== this.#generation) return;
            this.#keep('github', profile);
            this.#settled = true;
        };
        try {
            const { status, body } = await this.#github.account(call => call('GET', '/user'));
            const { id, login, name } = (body ?? {}) as { id?: unknown; login?: unknown; name?: unknown };
            if (status !== 200 || typeof id !== 'number' || typeof login !== 'string' || !LOGIN.test(login)) return;
            settle(gitProfile({ name: name || login, email: `${id}+${login}@users.noreply.github.com` }));
        } catch (error) {
            // Offline keeps what was read before.
            if (accessProblemOf(error) === 'login_required') settle(null);
        }
    }

    async #readAccount(): Promise<void> {
        const generation = this.#generation;
        const profile = await this.account?.().catch(() => undefined);
        if (profile !== undefined && generation === this.#generation) this.#keep('clowdy', gitProfile(profile));
    }
}

/** A value as git's configuration reads it back. */
const quoted = (value: string) => `"${value.replace(/[\\"]/g, '\\$&')}"`;
