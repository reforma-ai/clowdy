import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PROVIDERS } from '../src/providers/builtin';
import { LoginSessions, parseSignInOutput, signInArgs } from '../src/providers/login';
import { ProvidersService } from '../src/providers/service';
import { testSpec } from './helpers';

import type { AgentInfo } from '@clowdy/protocol';
import type { AgentRegistry } from '../src/engine/acp/registry';
import type { Provider } from '../src/providers/types';

let root: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'clowdy-login-'));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

function program(name: string, body: string): string {
    const path = join(root, name);

    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);

    return path;
}

/** A login that waits for a code on its standard input, as Claude Code's does. */
const PASTE_LOGIN = {
    args: ['auth', 'login'],
    pasteCode: { prompt: /paste code here/i, hint: 'the code the page shows' },
};

const info = (): AgentInfo => ({
    id: 'claude',
    name: 'Claude Code',
    custom: false,
    enabled: true,
    status: 'ready',
    launch: 'claude',
});

/** A service whose agent `claude` is the script `body`, with a reader that says "signed in" once the marker file exists. */
function rig(
    body: string,
    {
        login = { args: ['auth', 'login'] },
        terminalLogin,
        beforeRead,
        ...options
    }: {
        loginTimeoutMs?: number;
        announce?: () => void;
        onSignedIn?: (id: string) => void;
        headless?: boolean;
        /** `null`: the provider has no login the daemon can run. */
        login?: Provider['login'] | null;
        terminalLogin?: Provider['terminalLogin'];
        /** Holds every read of the account until it settles. */
        beforeRead?: () => Promise<void>;
    } = {}
) {
    const marker = join(root, 'signed-in');
    const announced: number[] = [];
    const registry = {
        probeTarget: async () => ({
            program: program('claude', body.replaceAll('$MARKER', marker)),
            env: { PATH: process.env.PATH ?? '' },
        }),
        list: async () => [info()],
        nameOf: () => 'Claude Code',
    } as unknown as AgentRegistry;
    const provider: Provider = {
        ...testSpec('claude'),
        ...(login && { login }),
        ...(terminalLogin && { terminalLogin }),
        read: async () => {
            await beforeRead?.();

            return {
                signIn: { status: (await Bun.file(marker).exists()) ? 'signed-in' : 'signed-out' },
                usage: { state: 'unavailable', windows: [] },
            };
        },
    };
    const service = new ProvidersService({
        registry,
        providers: [provider],
        announce: () => void announced.push(1),
        cwd: root,
        ...options,
    });
    const session = () => service.decorate([info()])[0]!.signInSession;
    const until = async (check: () => boolean) => {
        for (let i = 0; i < 200 && !check(); i++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    };

    return { service, session, until, announced };
}

describe('parseSignInOutput', () => {
    test('finds the link and the code, whatever the program printed around them', () => {
        expect(
            parseSignInOutput(
                'Opening browser to sign in…\nIf it did not open, visit:\n  https://claude.ai/oauth/authorize?code=true&client_id=abc.\n'
            )
        ).toEqual({ url: 'https://claude.ai/oauth/authorize?code=true&client_id=abc' });
        expect(
            parseSignInOutput(
                'Navigate to this URL to authenticate:\n\nhttps://auth.openai.com/oauth/authorize?x=1\n\nEnter this one-time code: ABCD-1234\n'
            )
        ).toEqual({ url: 'https://auth.openai.com/oauth/authorize?x=1', code: 'ABCD-1234' });
        expect(
            parseSignInOutput(
                '\u001B]8;;https://cursor.com/loginDeepControl?x=1\u001B\\open this\u001B]8;;\u001B\\ and https://cursor.com/docs'
            )
        ).toEqual({ url: 'https://cursor.com/loginDeepControl?x=1' });
        expect(
            parseSignInOutput(
                'First copy your one-time code: QKBIQDWP\nThen open this URL on any device to authorize: https://gitlab.com/oauth/device\n'
            )
        ).toEqual({ url: 'https://gitlab.com/oauth/device', code: 'QKBIQDWP' });
        expect(parseSignInOutput('error: access_denied')).toEqual({ denied: true });
        expect(parseSignInOutput('nothing to see')).toEqual({});
    });

    test("takes the page, not the program's own listener, and no code from inside a link", () => {
        const output =
            'Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate:\n\nhttps://auth.openai.com/oauth/authorize?client_id=app_X&state=AB12-CD34\n';

        expect(parseSignInOutput(output)).toEqual({
            url: 'https://auth.openai.com/oauth/authorize?client_id=app_X&state=AB12-CD34',
        });
        expect(parseSignInOutput('Starting local login server on http://127.0.0.1:1455.\n')).toEqual({});
        expect(parseSignInOutput(`${output}Enter this one-time code: WXYZ-5678`)).toMatchObject({ code: 'WXYZ-5678' });
    });

    test('reads what GitHub Copilot CLI and Hermes Agent printed (run on 2026-12-02 and stopped)', () => {
        expect(
            parseSignInOutput(
                'To authenticate, visit https://github.com/login/device and enter code F16B-AC76\nWaiting for authorization...\n'
            )
        ).toEqual({ url: 'https://github.com/login/device', code: 'F16B-AC76' });
        // Hermes names the portal first and the page for the code after: the page with the code is the one to open.
        expect(
            parseSignInOutput(
                'Starting Hermes login via Nous Portal...\nPortal: https://portal.nousresearch.com\n\nTo continue:\n  1. Open: https://portal.nousresearch.com/manage-subscription?user_code=2MKA-8TKY\n  2. If prompted, enter code: 2MKA-8TKY\nWaiting for approval (polling every 1s)...\n'
            )
        ).toEqual({
            url: 'https://portal.nousresearch.com/manage-subscription?user_code=2MKA-8TKY',
            code: '2MKA-8TKY',
        });
    });
});

describe('the sign-in of each provider on a server (run in a container with no account and stopped)', () => {
    test('reads the device-code logins and the one that polls', () => {
        // `codex login --device-auth` 0.173.0
        expect(
            parseSignInOutput(
                'Follow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device\n\n2. Enter this one-time code (expires in 15 minutes)\n   WXYZ-ABCDE\n\nContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.\n'
            )
        ).toEqual({ url: 'https://auth.openai.com/codex/device', code: 'WXYZ-ABCDE' });
        // `kimi login` 2.8.1
        expect(
            parseSignInOutput(
                'Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH\nIf the browser did not open, paste the URL above and enter code: ABCD-EFGH\nCode expires in 1800s.\nWaiting for authorization to complete…\n'
            )
        ).toEqual({ url: 'https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH', code: 'ABCD-EFGH' });
        // `grok login --device-auth` 2.0.31: one link and no code, and the program ends by itself.
        expect(
            parseSignInOutput(
                'Open this URL in a browser to sign in:\n\n  https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3Dabc%26uuid%3Ddef%26surface%3Dgrok-build&force_authkit=1\n\nWaiting for the sign-in to finish...\n'
            )
        ).toEqual({
            url: 'https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3Fchallenge%3Dabc%26uuid%3Ddef%26surface%3Dgrok-build&force_authkit=1',
        });
        // `cursor-agent login` 2026.12.02: a link with its own challenge, and the program polls for the answer, so there is no code.
        expect(
            parseSignInOutput(
                'Starting login process...\nAuthenticating with Cursor...\nWaiting for browser authentication...\nOpen a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=abc&uuid=def&mode=login&redirectTarget=cli&supportsSelectedTeamLogin=true\n'
            )
        ).toEqual({
            url: 'https://cursor.com/loginDeepControl?challenge=abc&uuid=def&mode=login&redirectTarget=cli&supportsSelectedTeamLogin=true',
        });
    });

    test('Codex signs in with its device-code flow there, Claude Code and Antigravity with a code pasted back', () => {
        const provider = (id: string) => PROVIDERS.find(candidate => candidate.spec.id === id);

        expect(signInArgs(provider('codex'), false)).toEqual(['login']);
        expect(signInArgs(provider('codex'), true)).toEqual(['login', '--device-auth']);
        // The same program on a machine with a browser and on a server: there the redirect finishes it, here the person pastes the code the page shows.
        expect(signInArgs(provider('claude'), false)).toEqual(['auth', 'login', '--claudeai']);
        expect(signInArgs(provider('claude'), true)).toEqual(['auth', 'login', '--claudeai']);
        expect(signInArgs(provider('antigravity'), true)).toEqual(['acp', '--login']);
        // Logins that print a code or poll are the same everywhere.
        for (const id of ['cursor', 'kimi', 'copilot', 'grok', 'hermes', 'claude', 'antigravity']) {
            expect(signInArgs(provider(id), true)).toEqual(signInArgs(provider(id), false));
            expect(signInArgs(provider(id), true)).toBeDefined();
        }
        // Pi and OpenCode have a login only a terminal runs.
        for (const id of ['opencode', 'pi']) {
            expect(signInArgs(provider(id), true)).toBeUndefined();
            expect(provider(id)?.terminalLogin).toBeDefined();
        }
    });

    test('names what each paste-code login prints when it waits (Claude Code 2.1.335, Antigravity 1.5.22, run with no account)', () => {
        const claude = PROVIDERS.find(candidate => candidate.spec.id === 'claude')!.login!.pasteCode!;
        const agy = PROVIDERS.find(candidate => candidate.spec.id === 'antigravity')!.login!.pasteCode!;

        expect(claude.prompt.test('Opening browser to sign in…\nPaste code here if prompted > ')).toBe(true);
        expect(claude.prompt.test('Opening browser to sign in…')).toBe(false);
        expect(
            agy.prompt.test(
                'Then paste the authorization code, or the full URL of the page you land on, and press Enter:'
            )
        ).toBe(true);
        // The link Antigravity prints, whose redirect is a page of Google's.
        expect(
            parseSignInOutput(
                'Open this link in a browser to log in with Google:\nhttps://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc\n'
            ).url
        ).toStartWith('https://accounts.google.com/o/oauth2/v2/auth?');
    });
});

describe('signing in', () => {
    test('runs the login program, passes on its link and code, and reads the account when it ends well', async () => {
        const signedIn: string[] = [];
        const { service, session, until, announced } = rig(
            'echo "Visit https://claude.ai/login?x=1 and enter ABCD-1234"; sleep 0.3; touch "$MARKER"; exit 0',
            { onSignedIn: id => signedIn.push(id) }
        );

        service.decorate([info()]);
        service.signIn('claude');

        expect(session()).toMatchObject({ step: 'starting' });

        await until(() => session()?.url !== undefined);

        expect(session()).toMatchObject({ step: 'waiting', url: 'https://claude.ai/login?x=1', code: 'ABCD-1234' });

        await until(() => session()?.step === 'done');
        await until(() => service.decorate([info()])[0]!.signIn?.status === 'signed-in');

        expect(session()?.step).toBe('done');
        expect(service.decorate([info()])[0]!.signIn?.status).toBe('signed-in');
        expect(signedIn).toEqual(['claude']);
        expect(announced.length).toBeGreaterThan(2);
    });

    test('goes on, with nothing left to do or cancel, until the account is read', async () => {
        let release = () => {};
        let reads = 0;
        const { service, session, until } = rig(
            'echo "Visit https://claude.ai/login?x=1"; read code; touch "$MARKER"; exit 0',
            {
                login: { args: ['auth', 'login'], pasteCode: { hint: 'the code the page shows', prompt: /Paste/ } },
                beforeRead: () => (reads++ === 0 ? Promise.resolve() : new Promise(resolve => (release = resolve))),
            }
        );
        const signIn = () => service.decorate([info()])[0]!.signIn?.status;

        await service.readNow('claude');
        service.signIn('claude');
        await until(() => session()?.pasteCode !== undefined);
        service.submitSignInCode('claude', 'secret-code');
        await until(() => session()?.finishing === true);
        await until(() => reads === 2);

        expect(session()).toMatchObject({ step: 'waiting', finishing: true });
        expect(session()?.pasteCode).toBeUndefined();
        expect(signIn()).toBe('signed-out');

        service.cancelSignIn('claude');
        release();
        await until(() => session()?.step !== 'waiting');

        expect(session()?.step).toBe('done');
        expect(session()?.finishing).toBeUndefined();
        expect(signIn()).toBe('signed-in');
    });

    test('is done without the account when reading it fails or takes too long', async () => {
        for (const onSignedIn of [() => new Promise<void>(() => {}), () => Promise.reject(new Error('no account'))]) {
            const logins = new LoginSessions({
                registry: {
                    nameOf: () => 'Claude Code',
                    probeTarget: async () => ({
                        program: program('claude', 'exit 0'),
                        env: { PATH: process.env.PATH ?? '' },
                    }),
                } as unknown as AgentRegistry,
                providers: new Map([['claude', { login: { args: [] } }]]),
                announce: () => {},
                onSignedIn,
                cwd: root,
                accountReadLimitMs: 50,
            });

            logins.start('claude');

            for (let i = 0; i < 200 && logins.get('claude')?.step !== 'done'; i++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }

            expect(logins.get('claude')).toMatchObject({ step: 'done' });
            expect(logins.get('claude')?.finishing).toBeUndefined();
        }
    });

    test('reports why a login failed, and can be started again', async () => {
        const { service, session, until } = rig('echo "Login failed: the code expired" >&2; exit 1');

        service.signIn('claude');
        await until(() => session()?.step === 'failed');

        expect(session()).toMatchObject({ step: 'failed', message: 'Login failed: the code expired' });

        service.signIn('claude');

        expect(session()?.step).toBe('starting');
        await until(() => session()?.step === 'failed');
    });

    test('refuses a second sign-in while one runs, and cancel ends the program', async () => {
        const { service, session, until } = rig('echo started; sleep 30');

        service.signIn('claude');
        await until(() => session()?.step === 'waiting');

        expect(() => service.signIn('claude')).toThrow('already running');

        service.cancelSignIn('claude');
        await until(() => session()?.step === 'cancelled');

        expect(session()).toMatchObject({ step: 'cancelled', message: 'Sign-in cancelled' });
    });

    test('stops a login that takes too long, and one that the page refused', async () => {
        const slow = rig('sleep 30', { loginTimeoutMs: 200 });

        slow.service.signIn('claude');
        await slow.until(() => slow.session()?.step === 'failed');

        expect(slow.session()).toMatchObject({ step: 'failed', message: 'The sign-in took too long' });

        const denied = rig('echo "error: access_denied"; sleep 30');

        denied.service.signIn('claude');
        await denied.until(() => denied.session()?.step === 'failed');

        expect(denied.session()).toMatchObject({ step: 'failed', message: 'The sign-in was refused' });
    });

    test('is not a sign-in when the program was stopped by the deadline and then left with exit code 0', async () => {
        // A program that catches the stop and says it ended well.
        const { service, session, until } = rig(
            `exec '${process.execPath}' -e "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"`,
            { loginTimeoutMs: 400 }
        );

        service.signIn('claude');
        await until(() => session()?.step === 'failed' || session()?.step === 'done');

        expect(session()).toMatchObject({ step: 'failed', message: 'The sign-in took too long' });
    });

    test('goes on when announcing to the clients fails, from the output of the program and from its end', async () => {
        const logged = spyOn(console, 'error').mockImplementation(() => undefined);

        try {
            const { service, session, until } = rig(
                'echo "Visit https://claude.ai/login?x=1"; sleep 0.2; touch "$MARKER"; exit 0',
                {
                    announce: () => {
                        throw new Error('the database is closed');
                    },
                }
            );

            service.signIn('claude');
            await until(() => session()?.step === 'done');
            await until(() => service.decorate([info()])[0]!.signIn?.status === 'signed-in');

            expect(session()).toMatchObject({ step: 'done', url: 'https://claude.ai/login?x=1' });
            expect(service.decorate([info()])[0]!.signIn?.status).toBe('signed-in');
        } finally {
            logged.mockRestore();
        }
    });

    test('a server runs the device-code arguments, this machine the plain ones', async () => {
        const login = { args: ['login'], headless: ['login', '--device-auth'] };
        const args = async (headless: boolean) => {
            const { service, session, until } = rig('echo "ran with $*" >&2; exit 1', { login, headless });

            service.signIn('claude');
            await until(() => session()?.step === 'failed');

            return session()?.message;
        };

        expect(await args(true)).toBe('ran with login --device-auth');
        expect(await args(false)).toBe('ran with login');
    });

    test('a login that takes a pasted code runs on a server too, and the card has no note about a terminal', async () => {
        const server = rig('exit 0', { login: PASTE_LOGIN, headless: true });

        server.service.decorate([info()]);
        await new Promise(resolve => setTimeout(resolve, 50));

        const [agent] = server.service.decorate([info()]);

        expect(agent).toMatchObject({ canSignIn: true, signIn: { status: 'signed-out' } });
        expect(agent!.canSignInInTerminal).toBeUndefined();
        expect(agent!.signIn?.detail).toBeUndefined();
    });

    test('an agent whose login only a terminal runs gets the terminal offer, not a button', async () => {
        const { service, until } = rig('exit 0', { login: null, terminalLogin: { args: ['auth', 'login'] } });

        service.decorate([info()]);
        await until(() => service.decorate([info()])[0]!.signIn !== undefined);

        expect(service.decorate([info()])[0]).toMatchObject({ canSignIn: false, canSignInInTerminal: true });
        expect(() => service.signIn('claude')).toThrow('cannot sign in');
    });

    test('says so when the agent has no login to run or is not installed', async () => {
        const { service, session, until } = rig('exit 0');

        expect(() => service.signIn('other')).toThrow('cannot sign in');

        const missing = new ProvidersService({
            registry: {
                probeTarget: async () => undefined,
                list: async () => [info()],
                nameOf: () => 'Claude Code',
            } as unknown as AgentRegistry,
            providers: [
                {
                    ...testSpec('claude'),
                    login: { args: ['login'] },
                    read: async () => ({ signIn: { status: 'unknown' }, usage: { state: 'unavailable', windows: [] } }),
                },
            ],
            announce: () => undefined,
        });

        missing.signIn('claude');
        await until(() => missing.decorate([info()])[0]!.signInSession?.step === 'failed');

        expect(missing.decorate([info()])[0]!.signInSession).toMatchObject({
            step: 'failed',
            message: expect.stringContaining('not installed'),
        });
        expect(session()).toBeUndefined();
    });
});

describe('a login that waits for a code pasted back', () => {
    /** Claude Code's way: a link, the prompt, one line from standard input. A code that starts with `good` signs in; the program writes what it read to `received`. */
    const asking = (extra = '') =>
        `echo "If the browser didn't open, visit: https://claude.ai/oauth/authorize?id=abc"
printf 'Paste code here if prompted > '
read code
echo "$code" > "${root}/received"
case "$code" in good*) touch "$MARKER"; exit 0;; esac
${extra}echo "Invalid code: $code" >&2
exit 1`;
    const received = async () => (await Bun.file(join(root, 'received')).text()).trim();

    test('shows the box once the program asks, writes the pasted line to its standard input, and reads the account when it ends well', async () => {
        const { service, session, until, announced } = rig(asking(), { login: PASTE_LOGIN, headless: true });

        service.decorate([info()]);
        service.signIn('claude');
        await until(() => session()?.pasteCode !== undefined);

        expect(session()).toMatchObject({
            step: 'waiting',
            url: 'https://claude.ai/oauth/authorize?id=abc',
            pasteCode: { hint: 'the code the page shows' },
        });
        expect(session()?.pasteCode?.sent).toBeUndefined();

        service.submitSignInCode('claude', 'good-placeholder-1');

        expect(session()?.pasteCode).toEqual({ hint: 'the code the page shows', sent: true });

        await until(() => session()?.step === 'done');
        await until(() => service.decorate([info()])[0]!.signIn?.status === 'signed-in');

        expect(await received()).toBe('good-placeholder-1');
        expect(session()).toMatchObject({ step: 'done' });
        // Nothing waits for a code any more.
        expect(session()?.pasteCode).toBeUndefined();
        expect(service.decorate([info()])[0]!.signIn?.status).toBe('signed-in');
        expect(announced.length).toBeGreaterThan(2);
        expect(() => service.submitSignInCode('claude', 'good-placeholder-2')).toThrow('not waiting for a code');
    });

    test('shows no box before the program printed what it waits for, and refuses a code until then', async () => {
        const { service, session, until } = rig('sleep 0.4; echo "Paste code here if prompted >"; read code; exit 0', {
            login: PASTE_LOGIN,
        });

        service.signIn('claude');
        await until(() => session()?.step === 'waiting');

        expect(session()?.pasteCode).toBeUndefined();
        expect(() => service.submitSignInCode('claude', 'good-placeholder-1')).toThrow('not waiting for a code');

        await until(() => session()?.pasteCode !== undefined);

        expect(session()?.pasteCode).toEqual({ hint: 'the code the page shows' });
        service.cancelSignIn('claude');
        await until(() => session()?.step === 'cancelled');
    });

    test('a program that has no code to wait for gets no box and takes no code', async () => {
        const { service, session, until } = rig(
            'echo "Visit https://claude.ai/login?x=1 and enter ABCD-1234"; sleep 30'
        );

        service.signIn('claude');
        await until(() => session()?.code !== undefined);

        expect(session()?.pasteCode).toBeUndefined();
        expect(() => service.submitSignInCode('claude', 'good-placeholder-1')).toThrow('not waiting for a code');
        service.cancelSignIn('claude');
        await until(() => session()?.step === 'cancelled');
    });

    test('a program that ends before the code is pasted ends the sign-in, and a late code is refused', async () => {
        const { service, session, until } = rig(
            'echo "If the browser didn\'t open, visit: https://claude.ai/oauth/authorize?id=abc"; echo "Login failed: the link expired" >&2; exit 1',
            { login: PASTE_LOGIN }
        );

        service.signIn('claude');
        await until(() => session()?.step === 'failed');

        expect(session()).toMatchObject({ step: 'failed', message: 'Login failed: the link expired' });
        expect(session()?.pasteCode).toBeUndefined();
        expect(() => service.submitSignInCode('claude', 'good-placeholder-1')).toThrow('not waiting for a code');
    });

    test('a second code can be pasted while the program still waits, and the sign-in ends with the one that was right', async () => {
        const { service, session, until } = rig(
            `echo "visit https://claude.ai/oauth/authorize?id=abc"
while true; do
    printf 'Paste code here if prompted > '
    read code || exit 1
    echo "$code" >> "${root}/received"
    case "$code" in good*) touch "$MARKER"; exit 0;; esac
    echo "That code did not work" >&2
done`,
            { login: PASTE_LOGIN }
        );

        service.signIn('claude');
        await until(() => session()?.pasteCode !== undefined);
        service.submitSignInCode('claude', 'wrong-placeholder');
        await until(() => existsSync(join(root, 'received')));
        service.submitSignInCode('claude', 'good-placeholder-2');
        await until(() => session()?.step === 'done');

        expect(await Bun.file(join(root, 'received')).text()).toBe('wrong-placeholder\ngood-placeholder-2\n');
        expect(session()?.step).toBe('done');
    });

    test('refuses an empty code, more than one line, and a code for an agent that has no sign-in running', async () => {
        const { service, session, until } = rig(asking(), { login: PASTE_LOGIN });

        expect(() => service.submitSignInCode('claude', 'good-placeholder-1')).toThrow('not waiting for a code');

        service.signIn('claude');
        await until(() => session()?.pasteCode !== undefined);

        expect(() => service.submitSignInCode('claude', 'good-one\ngood-two')).toThrow('one line');
        expect(() => service.submitSignInCode('claude', 'good-one\rgood-two')).toThrow('one line');

        service.cancelSignIn('claude');
        await until(() => session()?.step === 'cancelled');
        // Nothing reached the program.
        expect(existsSync(join(root, 'received'))).toBe(false);
    });

    test('the pasted code is in no session, no message, no log: not even when the program prints it back', async () => {
        const secret = 'good-SECRET-0123456789abcdef';
        const logged: unknown[][] = [];
        const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(method =>
            spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args))
        );
        const snapshots: string[] = [];

        try {
            // The program fails and quotes what it was given, twice: on its error line and in an address of its own.
            const { service, session, until } = rig(
                `echo "visit https://claude.ai/oauth/authorize?id=abc"
printf 'Paste code here if prompted > '
read code
echo "Request: https://claude.ai/oauth/token?code=$code&grant=1"
echo "Invalid code: $code" >&2
exit 1`,
                { login: PASTE_LOGIN, announce: () => void 0 }
            );
            const snapshot = () => snapshots.push(JSON.stringify(service.decorate([info()])));

            service.signIn('claude');
            await until(() => session()?.pasteCode !== undefined);
            snapshot();
            service.submitSignInCode('claude', secret);
            snapshot();
            await until(() => session()?.step === 'failed');
            snapshot();

            expect(session()).toMatchObject({ step: 'failed', message: 'Invalid code: [code]' });
            // The address the program printed back is the link now, with the code hidden.
            expect(session()?.url).not.toContain(secret);
        } finally {
            for (const spy of spies) spy.mockRestore();
        }

        expect(snapshots).toHaveLength(3);
        expect(snapshots.join('\n')).not.toContain(secret);
        expect(JSON.stringify(logged)).not.toContain(secret);
    });

    test('shows what the program said about a code it did not take, in its words, without the code', async () => {
        const secret = 'good-SECRET-0123456789';
        const { service, session, until } = rig(
            `echo "visit https://claude.ai/oauth/authorize?id=abc"
while true; do
    printf 'Paste code here if prompted > '
    read code || exit 1
    echo "That doesn't look like the full code ($code). Copy all of it." >&2
done`,
            { login: PASTE_LOGIN }
        );

        service.signIn('claude');
        await until(() => session()?.pasteCode !== undefined);

        expect(session()?.pasteCode?.reply).toBeUndefined();

        service.submitSignInCode('claude', secret);
        await until(() => session()?.pasteCode?.reply !== undefined);

        // The program goes on waiting; what it said is there, with the code cleaned out of it.
        expect(session()).toMatchObject({
            step: 'waiting',
            pasteCode: { sent: true, reply: "That doesn't look like the full code ([code]). Copy all of it." },
        });
        expect(JSON.stringify(service.decorate([info()]))).not.toContain(secret);
        service.cancelSignIn('claude');
        await until(() => session()?.step === 'cancelled');
    });

    test('hides the parts of a pasted address too, as the program may quote one alone', async () => {
        const secret = 'ABCDEFGH12345678';
        const address = `https://antigravity.google/oauth-callback?code=${secret}&state=xyz`;
        const { service, session, until } = rig(
            `echo "Open this link: https://accounts.google.com/o/oauth2/auth?x=1"
printf 'Then paste the authorization code or URL: '
read url
echo "Could not exchange ${secret}" >&2
exit 1`,
            {
                login: {
                    args: ['acp', '--login'],
                    pasteCode: { prompt: /paste the authorization code/i, hint: 'the code' },
                },
            }
        );

        service.signIn('claude');
        await until(() => session()?.pasteCode !== undefined);
        service.submitSignInCode('claude', address);
        await until(() => session()?.step === 'failed');

        expect(session()?.message).toEndWith('Could not exchange [code]');
        expect(JSON.stringify(service.decorate([info()]))).not.toContain(secret);
    });
});
