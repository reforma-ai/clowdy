import { spawnInOwnGroup } from '../engine/process';

import type { AgentSignInSession, MessageDescriptor } from '@clowdy/protocol';
import type { AgentRegistry } from '../engine/acp/registry';
import type { AgentProcess } from '../engine/process';
import type { Provider } from './types';

const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
/** A finished session stays visible this long, so the page can say how it ended. */
const KEEP_FINISHED_MS = 2 * 60_000;
const OUTPUT_TAIL_CHARS = 8000;
/** After the program ended, output it wrote last may still be on its way: wait this long for the pipes to close. */
const OUTPUT_GRACE_MS = 200;
/** A sign-in that ended well waits this long for the account to be read before it is called done without it. */
const ACCOUNT_READ_LIMIT_MS = 30_000;

export class SignInError extends Error {
    constructor(
        readonly kind: 'invalid' | 'conflict',
        message: string,
        readonly messageDescriptor?: MessageDescriptor
    ) {
        super(message);
    }
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences are the point
const OSC_LINK = /\u001B\]8;[^;\u0007\u001B]*;([^\u0007\u001B]+)(?:\u0007|\u001B\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences are the point
const ESCAPES = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B\[[0-9;?]*[ -/]*[@-~]|\u001B[@-Z\\-_]/g;

const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/g;
/** The address of the login program's own listener (`Starting local login server on http://localhost:1455`): the page is somewhere else. */
const LOOPBACK = /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

/** What a login program printed that a person needs: the link to open, and a one-time code to enter there. */
export function parseSignInOutput(output: string): { url?: string; code?: string; denied?: boolean } {
    // A terminal hyperlink names its target apart from its text: the last one is the one on screen.
    const hyperlinks = [...output.matchAll(OSC_LINK)].map(match => match[1]!);
    const plain = output.replace(ESCAPES, '');
    const links = [...plain.matchAll(URL_IN_TEXT)]
        .map(match => match[0].replace(/[.,;:)\]]+$/, ''))
        .filter(link => !LOOPBACK.test(link));
    // Not inside a link: its ids and states have the shape of a code too.
    // A code without a dash (`glab`'s `one-time code: QKBIQDWP`) is taken only where the program names it as the code.
    const text = plain.replace(URL_IN_TEXT, ' ');
    const code =
        /\b[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b/.exec(text)?.[0] ?? /one-time code:\s*([A-Z0-9]{6,12})\b/i.exec(text)?.[1];
    // A program that names its portal first and the page for the code after (`Portal: https://portal.example.com`, `Open: https://portal.example.com/approve?user_code=ABCD-1234`) means the page with the code.
    const printed = (code && links.find(link => link.includes(code))) || links[0];
    const url = hyperlinks.at(-1) ?? printed;

    return {
        ...(url && { url }),
        ...(code && { code }),
        ...(/access_denied|authorization denied|login (was )?cancel+ed/i.test(plain) && { denied: true }),
    };
}

/** The arguments the login program is started with, or `undefined` when the agent has no login the daemon can run. */
export function signInArgs(provider: Pick<Provider, 'login'> | undefined, headless: boolean): string[] | undefined {
    const login = provider?.login;

    if (!login) {
        return undefined;
    }

    return headless ? (login.headless ?? login.args) : login.args;
}

/** What stands in the program's output for a code the person pasted, if the program printed it back. */
const REDACTED = '[code]';
/** The shortest piece of a pasted address worth hiding on its own: `state=1` is not a secret and would punch holes in every other word. */
const MIN_SECRET_PART = 8;

/**
 * Everything of a pasted code that must not appear in the program's output: the text itself and, when it is the address of the page the person landed on, the values in its query and
 * fragment (the code is one of them), which a program may quote without the rest.
 */
function secretsOf(code: string): string[] {
    const parts = new Set([code]);

    try {
        const url = new URL(code);

        for (const value of [...url.searchParams.values(), ...new URLSearchParams(url.hash.slice(1)).values()]) {
            if (value.length >= MIN_SECRET_PART) {
                parts.add(value);
            }
        }
    } catch {
        // Not an address: the code alone.
    }

    return [...parts];
}

/** `output` with every secret in it replaced, longest first so a code inside a longer pasted address goes with it. */
function redact(output: string, secrets: readonly string[]): string {
    return [...secrets]
        .sort((a, b) => b.length - a.length)
        .reduce((text, secret) => text.replaceAll(secret, REDACTED), output);
}

/** The last line of output that says something, for the message of a failed sign-in. */
function lastLine(output: string): string | undefined {
    return output
        .replace(ESCAPES, '')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .at(-1)
        ?.slice(0, 200);
}

interface Session extends AgentSignInSession {
    endedAt?: number;
}

/** How much of what a program printed after a code is kept to find its reply in. */
const REPLY_TAIL_CHARS = 2000;

/** What the program said after a code was handed to it: its last line that is not the prompt asking again. */
function replyOf(output: string, prompt: RegExp | undefined): string | undefined {
    return output
        .replace(ESCAPES, '')
        .split('\n')
        .map(line => line.trim())
        .filter(line => line && !prompt?.test(line))
        .at(-1)
        ?.slice(0, 200);
}

/** One sign-in as the service holds it. `secrets` are what the person pasted: they live here only, are never part of `session`, and are dropped when the program ends. */
interface Entry {
    session: Session;
    proc?: AgentProcess;
    cancelled: boolean;
    secrets: string[];
    /** What the program printed since the last code was handed to it, cleaned of the code; absent before the first. */
    since?: string;
}

export interface LoginOptions {
    /** What a sign-in asks of the registry: the name to say, and the program with its environment. The GitHub CLI's sign-in has a registry of its own that answers these two. */
    registry: Pick<AgentRegistry, 'nameOf' | 'probeTarget'>;
    providers: ReadonlyMap<string, Pick<Provider, 'login'>>;
    /** Tells the clients the session changed. */
    announce: () => void;
    /** Called once a login program ended well: the account is read again. The session is `finishing` until this settles, and `done` after it, whatever came of the read. */
    onSignedIn: (id: string) => void | Promise<void>;
    now?: () => number;
    cwd: string;
    timeoutMs?: number;
    accountReadLimitMs?: number;
    /** The daemon runs on a server: its agents sign in with the vendor's device-code login where there is one (`Provider.login.headless`). */
    headless?: boolean;
}

/**
 * Runs the vendor's own login program (`claude auth login`, `codex login`, `cursor-agent login`) for the person. The
 * program keeps the tokens in its own store; this only starts it, passes on the link and code it
 * prints, hands it the code the person pastes when it waits for one (`Provider.login.pasteCode`), and notices how it ended. One sign-in per agent at a time. Nothing here sees a
 * token, and a pasted code goes to the program's standard input and nowhere else.
 */
export class LoginSessions {
    private sessions = new Map<string, Entry>();
    private now: () => number;
    private timeoutMs: number;
    private headless: boolean;

    constructor(private options: LoginOptions) {
        this.now = options.now ?? Date.now;
        this.timeoutMs = options.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
        this.headless = options.headless ?? false;
    }

    /** The session to show for `id`: one in progress, or one that ended recently. */
    get(id: string): AgentSignInSession | undefined {
        const entry = this.sessions.get(id);

        if (!entry) {
            return undefined;
        }

        if (entry.session.endedAt !== undefined && this.now() - entry.session.endedAt > KEEP_FINISHED_MS) {
            this.sessions.delete(id);

            return undefined;
        }

        const { endedAt: _endedAt, ...session } = entry.session;

        return session;
    }

    /** Starts the login at once and answers; progress is read with `get`. Refused when the agent has no login to run here, or one is running. */
    start(id: string): void {
        const provider = this.options.providers.get(id);

        if (!signInArgs(provider, this.headless)) {
            throw new SignInError('invalid', `Clowdy cannot sign in to ${this.options.registry.nameOf(id)} for you`);
        }

        const running = this.sessions.get(id);

        if (running && running.session.endedAt === undefined) {
            throw new SignInError('conflict', `A sign-in to ${this.options.registry.nameOf(id)} is already running`);
        }

        const entry: Entry = { session: { step: 'starting', startedAt: this.now() }, cancelled: false, secrets: [] };

        this.sessions.set(id, entry);
        void this.run(id, entry).catch(error =>
            this.finish(
                entry,
                'failed',
                `The sign-in to ${this.options.registry.nameOf(id)} broke: ${error instanceof Error ? error.message : String(error)}`
            )
        );
    }

    /**
     * Writes what the person pasted, and a newline, to the standard input of the program of the sign-in that waits for a code. The text is kept only to hide it should the program
     * print it back (`redact`); it is in no message, no session and no log, and the errors here do not quote it. A program that has not printed what it waits for yet takes it
     * from the pipe as soon as it reads.
     */
    submitCode(id: string, code: string): void {
        const name = this.options.registry.nameOf(id);
        const entry = this.sessions.get(id);
        const stdin = entry?.proc?.child.stdin;

        if (!entry || entry.session.endedAt !== undefined || !entry.session.pasteCode || !stdin?.writable) {
            throw new SignInError('invalid', `${name} is not waiting for a code`);
        }

        if (/[\r\n\0]/.test(code.trim())) {
            throw new SignInError('invalid', 'A code is one line of text', { key: 'daemon_e9fad61d0f4a' });
        }

        const text = code.trim();

        entry.secrets.push(...secretsOf(text));
        entry.since = '';
        stdin.write(`${text}\n`);
        entry.session.pasteCode = { ...entry.session.pasteCode, sent: true };
        this.options.announce();
    }

    /** Stops the sign-in in progress. */
    cancel(id: string): void {
        const entry = this.sessions.get(id);

        // One that is finishing has signed the person in already: there is nothing left to stop.
        if (!entry || entry.session.endedAt !== undefined || entry.session.finishing) {
            return;
        }

        entry.cancelled = true;
        entry.proc?.stop();

        // The program may be gone before it was ever started.
        if (!entry.proc) {
            this.finish(entry, 'cancelled', 'Sign-in cancelled');
        }
    }

    /** Stops every sign-in, for when the daemon stops. */
    stop(): void {
        for (const entry of this.sessions.values()) {
            entry.cancelled = true;
            entry.proc?.stop();
        }
    }

    private finish(entry: Pick<Entry, 'session' | 'secrets' | 'since'>, step: Session['step'], message?: string): void {
        if (entry.session.endedAt !== undefined) {
            return;
        }

        entry.session.step = step;
        entry.session.endedAt = this.now();
        delete entry.session.finishing;
        this.dropCode(entry);

        if (message) {
            entry.session.message = message;
        }

        this.options.announce();
    }

    /** Nothing waits for a code any more, and nothing is left that could print one. */
    private dropCode(entry: Pick<Entry, 'session' | 'secrets' | 'since'>): void {
        delete entry.session.pasteCode;
        entry.secrets = [];
        delete entry.since;
    }

    /** The program signed the person in: the session goes on until the account is read, so nobody sees a finished sign-in beside an account that is still signed out. */
    private async finishSignedIn(id: string, entry: Entry): Promise<void> {
        entry.session.finishing = true;
        this.dropCode(entry);
        this.options.announce();

        let limit: ReturnType<typeof setTimeout> | undefined;

        try {
            await Promise.race([
                this.options.onSignedIn(id),
                new Promise<void>(resolve => {
                    limit = setTimeout(resolve, this.options.accountReadLimitMs ?? ACCOUNT_READ_LIMIT_MS);
                }),
            ]);
        } catch (error) {
            // The person is signed in whatever came of the read; the next one says who they are.
            console.error(`[clowdy] reading the account of ${id} after its sign-in failed:`, error);
        } finally {
            clearTimeout(limit);
        }

        this.finish(entry, 'done');
    }

    private async run(id: string, entry: Entry): Promise<void> {
        const provider = this.options.providers.get(id);
        const args = signInArgs(provider, this.headless)!;
        const pasteCode = provider?.login?.pasteCode;
        const name = this.options.registry.nameOf(id);
        let target: Awaited<ReturnType<AgentRegistry['probeTarget']>>;

        this.options.announce();

        try {
            target = await this.options.registry.probeTarget(id);

            if (!target) {
                this.finish(entry, 'failed', `${name} is not installed or is switched off in Clowdy`);

                return;
            }

            if (entry.cancelled) {
                this.finish(entry, 'cancelled', 'Sign-in cancelled');

                return;
            }

            entry.proc = await spawnInOwnGroup({
                command: target.program,
                args,
                cwd: this.options.cwd,
                env: {
                    ...target.env,
                    NO_COLOR: '1',
                    TERM: 'dumb',
                    ...(id === 'grok' && { NO_OPEN_BROWSER: '1' }),
                    // The window opens the page on the user's press. Claude Code, Copilot and Python's webbrowser (Kimi) honor BROWSER;
                    // gh prefers GH_BROWSER. A successful no-op leaves their callback or polling active. Native macOS openers (Codex)
                    // can still open a tab themselves. Windows has no equivalent executable, so keep the vendor's normal opener there.
                    ...(process.platform !== 'win32' && { BROWSER: '/usr/bin/true', GH_BROWSER: '/usr/bin/true' }),
                },
            });
        } catch (error) {
            this.finish(
                entry,
                'failed',
                `Could not start ${name}: ${error instanceof Error ? error.message : String(error)}`
            );

            return;
        }

        const { proc } = entry;
        let output = '';
        // Ended by us (the deadline, a refusal): whatever the program then exits with, the person did not sign in.
        let stopped = false;
        const timer = setTimeout(() => {
            entry.session.message = 'The sign-in took too long';
            stopped = true;
            proc.stop();
        }, this.timeoutMs);
        const onData = (text: string) => {
            // What the person pasted is hidden before anything is read from the output: a program that prints it back (its error, the address it was given) must not hand it on.
            output = redact((output + text).slice(-OUTPUT_TAIL_CHARS), entry.secrets);

            const found = parseSignInOutput(output);
            const shown = () =>
                `${entry.session.url}|${entry.session.code}|${entry.session.pasteCode?.hint}|${entry.session.pasteCode?.reply}`;
            const before = shown();

            if (entry.since !== undefined) {
                entry.since = redact((entry.since + text).slice(-REPLY_TAIL_CHARS), entry.secrets);

                const reply = replyOf(entry.since, pasteCode?.prompt);

                if (reply && entry.session.pasteCode) {
                    entry.session.pasteCode = { ...entry.session.pasteCode, reply };
                }
            }

            if (found.url) {
                entry.session.url = found.url;
            }

            if (found.code) {
                entry.session.code = found.code;
            }

            // A box for the code once the program has printed what it waits for, or at least the link the code comes from.
            if (
                pasteCode &&
                !entry.session.pasteCode &&
                (found.url || pasteCode.prompt.test(output.replace(ESCAPES, '')))
            ) {
                entry.session.pasteCode = { hint: pasteCode.hint };
            }

            if (found.denied) {
                entry.session.message = 'The sign-in was refused';
                stopped = true;
                proc.stop();
            }

            if (before !== shown()) {
                this.options.announce();
            }
        };

        proc.child.stdout?.setEncoding('utf8').on('data', onData);
        proc.child.stderr?.setEncoding('utf8').on('data', onData);
        // The process reads its stderr from the start: what a program that failed at once wrote can be there before this listener is.
        onData(proc.stderr());
        proc.child.stdin?.on('error', () => undefined);
        entry.session.step = 'waiting';
        this.options.announce();

        const code = await new Promise<number | null>(resolve => {
            proc.child.once('exit', exitCode => {
                // Its last words may still be in the pipes (`close` says they are not), and a leftover that holds them open must not hold us.
                const grace = setTimeout(() => resolve(exitCode), OUTPUT_GRACE_MS);

                proc.child.once('close', () => {
                    clearTimeout(grace);
                    resolve(exitCode);
                });
            });
            proc.child.once('error', () => resolve(null));
        });

        clearTimeout(timer);

        if (entry.cancelled) {
            this.finish(entry, 'cancelled', 'Sign-in cancelled');
        } else if (code === 0 && !stopped) {
            await this.finishSignedIn(id, entry);
        } else {
            this.finish(
                entry,
                'failed',
                entry.session.message ?? lastLine(output) ?? `${name} ended the sign-in (exit code ${code ?? 'none'})`
            );
        }
    }
}
