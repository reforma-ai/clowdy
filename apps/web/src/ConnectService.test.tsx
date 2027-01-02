import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConnectService } from './ConnectService';
import { type ConnectEntry, readConnectEntry } from './connectEntry';

let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

const PAGE = {
    service: 'GitHub',
    organization: 'Acme',
    addAddress: 'https://github.com/apps/clowdy/installations/new',
};
const found = (accounts: object[]) => ({ ...PAGE, state: 'chosen-state', accounts });

async function open(entry: Partial<ConnectEntry>, answers: Record<string, unknown> = {}) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const calls: { path: string; body: unknown; csrf: string | null }[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        calls.push({
            path,
            body: init.body ? JSON.parse(init.body as string) : undefined,
            csrf: new Headers(init.headers).get('x-clowdy-csrf'),
        });
        const answer = path.startsWith('/auth/connect?') ? (answers.page ?? PAGE) : answers[path.split('/').at(-1)!];
        return typeof answer === 'number' ? Response.json({}, { status: answer }) : Response.json(answer);
    });
    const went = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    const draw = (csrf: string) =>
        act(async () =>
            root.render(
                <StrictMode>
                    <ConnectService entry={whole} csrf={csrf} />
                </StrictMode>
            )
        );
    const whole: ConnectEntry = { service: 'github', organization: 'org', isAdded: false, ...entry };
    await draw('csrf');
    const press = (name: string) =>
        act(async () => {
            const button = [...host.querySelectorAll('button')].find(each => each.textContent === name);
            button!.click();
        });
    return { host, calls, went, press, draw };
}

describe('the page that connects a service', () => {
    it('says what is connected to what, and goes to the service on a press', async () => {
        const { host, calls, went, press } = await open(
            {},
            { begin: { url: 'https://github.com/login/oauth/authorize' } }
        );
        expect(host.textContent).toContain('Connect GitHub to Acme');
        expect(calls.map(({ path }) => path)).toEqual(['/auth/connect?service=github&organization=org']);
        await press('Continue to GitHub');
        expect(calls.at(-1)).toEqual({
            path: '/auth/connect/begin',
            body: { service: 'github', organization: 'org' },
            csrf: 'csrf',
        });
        expect(went).toHaveBeenCalledWith('https://github.com/login/oauth/authorize');
    });

    it('offers only the accounts that are free, and connects the chosen one on a press', async () => {
        const { host, calls, press, draw } = await open(
            { returned: { state: 's', code: 'c' } },
            {
                finish: found([
                    { key: '9', name: 'globex', taken: 'elsewhere' },
                    { key: '11', name: 'acme' },
                ]),
                choose: { name: 'acme' },
            }
        );
        expect(calls.filter(({ path }) => path.endsWith('/finish'))).toHaveLength(1);
        expect(calls.some(({ path }) => path.endsWith('/choose'))).toBe(false);
        const options = [...host.querySelectorAll('[role=option]')];
        expect(options.map(each => [each.textContent, each.getAttribute('aria-disabled')])).toEqual([
            ['globexConnected to another Organization', 'true'],
            ['acme', null],
        ]);
        expect(options[1]!.getAttribute('aria-selected')).toBe('true');
        // The session of the page gets a new token on focus, and the choice stays.
        await draw('newer');
        await press('Connect');
        expect(calls.at(-1)).toEqual({
            path: '/auth/connect/choose',
            body: { state: 'chosen-state', account: '11' },
            csrf: 'newer',
        });
        expect(host.textContent).toContain('acme is connected to Acme');
    });

    it('names the Organization of this walk, also when another one began in the same tab', async () => {
        const { host } = await open(
            { returned: { state: 's', code: 'c' } },
            { finish: { ...found([{ key: '11', name: 'acme' }]), organization: 'Globex' } }
        );
        expect(host.textContent).toContain('Connect GitHub to Globex');
        expect(host.textContent).not.toContain('Acme');
    });

    it('leads to the app of the service when no account is theirs', async () => {
        const { host } = await open({ returned: { state: 's', code: 'c' } }, { finish: found([]) });
        expect(host.textContent).toContain('You own no GitHub account');
        expect(host.querySelector('a')!.href).toBe(PAGE.addAddress);
    });

    it.each([
        ['a cancelled sign-in', { returned: 'cancelled' as const }, {}, 'GitHub did not confirm the sign-in'],
        [
            'a request of another browser',
            { returned: { state: 's', code: 'c' } },
            { finish: { problem: 'expired' } },
            'opened in another browser',
        ],
        ['a member', {}, { page: 403 }, 'Only an administrator of the Organization'],
        ['a service that is not here', {}, { page: 404 }, 'cannot be connected here'],
    ])('says what is wrong with %s', async (_, entry, answers, text) => {
        const { host } = await open(entry, answers);
        expect(host.querySelector('[role=alert]')!.textContent).toContain(text);
    });

    it('goes on to the sign-in after the app was installed', async () => {
        const { went } = await open({ isAdded: true }, { begin: { url: 'https://github.com/go' } });
        expect(went).toHaveBeenCalledTimes(1);
    });
});

describe('the address of the page', () => {
    const read = (path: string, kept: Record<string, string> = {}) => {
        const replaceState = vi.fn();
        const storage = {
            getItem: (key: string) => kept[key] ?? null,
            setItem: (key: string, value: string) => void (kept[key] = value),
        };
        const entry = readConnectEntry({ href: `https://cloud.test${path}` }, { replaceState }, storage);
        return { entry, left: replaceState.mock.calls[0]?.[2], kept };
    };

    it('leaves no code in the history, and knows the Organization after the way back', () => {
        const { kept } = read('/connect/github?organization=org');
        const back = read('/connect/github/callback?code=c&state=s', kept);
        expect(back.entry).toEqual({
            service: 'github',
            organization: 'org',
            returned: { state: 's', code: 'c' },
            isAdded: false,
        });
        expect(back.left).toBe('/connect/github');
        expect(read('/connect/github/callback?error=access_denied&state=s', kept).entry!.returned).toBe('cancelled');
        expect(read('/connect/github?installation_id=99&setup_action=install', kept).entry).toEqual({
            service: 'github',
            organization: 'org',
            isAdded: true,
        });
    });

    it('takes no other page for it', () => {
        expect(read('/login?code=c&state=s')).toMatchObject({ entry: null, left: undefined });
        expect(read('/connect/github').entry).toEqual({ service: 'github', isAdded: false });
    });
});
