// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { Backends } from '../features/backends/backendsStore';
import { WebClientConfirmation } from '../features/backends/ClientTrustNotice';
import { CLOUD_IN, mockBackends, ok } from '../features/backends/testing';
import { notificationPreferences } from '../features/notifications/notificationPreferences';
import { openQuickSearch, quickSearchCommands } from '../features/quickSearch';
import { buttonNamed, press, settle, type } from '../features/remote/testing';
import { useCommands } from '../hotkeys';
import { RootStore, RootStoreProvider } from '../stores';
import { TitleBand } from './TitleBand';

import type { BackendClientTrustRequest } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The title band on the fixture daemon. The test build has no MobX observer plugin, so the band is drawn again by hand after the store changes, as the observer does in the app.
 */

const storage = { getItem: () => null, setItem: () => undefined };

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

/** The window's part that registers the palette's keys, as `Shell` does, so the button has keys to show. */
function Keyed() {
    useCommands(
        'app',
        quickSearchCommands({ available: () => store.showsProjectScreen, open: tab => openQuickSearch(store, tab) })
    );

    return <TitleBand />;
}

const draw = () =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <Keyed />
            </RootStoreProvider>
        );
    });

const searchButton = () => container.querySelector<HTMLElement>('button[aria-label="Search"]');
const field = () => document.body.querySelector<HTMLInputElement>('input[role="combobox"]');

beforeEach(async () => {
    // The modal animates by itself, whatever the motion setting; a test that ends while it moves leaves a cancelled animation behind.
    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));

    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    store = new RootStore(new FixtureTransport(), { storage });
    await store.load();
    await vi.waitFor(() => expect(store.showsProjectScreen).toBe(true));
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);

    act(() => reactRoot.unmount());
    vi.restoreAllMocks();
    store.dispose();
    document.body.innerHTML = '';
});

describe('the search button of the title band', () => {
    it.each([
        ['header', 'darwin', true, true],
        ['hidden', 'darwin', true, false],
        ['menu-bar', 'darwin', true, false],
        ['menu-bar', 'darwin', false, true],
        ['menu-bar', 'win32', true, false],
        ['menu-bar', 'win32', false, true],
        ['menu-bar', 'linux', true, true],
    ] as const)('shows activity for %s on %s with bridge %s', async (placement, platform, bridge, visible) => {
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { platform, ...(bridge && { nativeActivity: {} }) },
        });
        notificationPreferences.setIndicator('header');
        notificationPreferences.setIndicator(placement);
        await draw();
        expect(!!container.querySelector('button[aria-label^="Agent activity:"]')).toBe(visible);
        notificationPreferences.setIndicator('header');
    });

    it('shows an icon-only search button', async () => {
        await draw();
        // The command is registered in an effect, so the keys are known for the draw after the first.
        await draw();

        expect(searchButton()!.textContent).toBe('');
    });

    it('opens the palette on its first tab', async () => {
        await draw();
        await act(async () => searchButton()!.click());
        await vi.waitFor(() => expect(field()).not.toBeNull());

        expect(field()!.placeholder).toBe('Search tasks, commands, chats, documents, files and their contents');
    });

    it("stays in place but is disabled while Settings is over the project's screen", async () => {
        await draw();
        const before = searchButton();

        expect((before as HTMLButtonElement).disabled).toBe(false);
        act(() => store.ui.openSettings());
        await draw();

        expect(searchButton()).toBe(before);
        expect((searchButton() as HTMLButtonElement).disabled).toBe(true);
        expect(container.querySelector('header')).not.toBeNull();
    });
});

it('shows one approval request at a time and moves to the next when it is hidden', async () => {
    const backends = new Backends();
    const expiresAt = Date.now() + 60_000;
    let requests: BackendClientTrustRequest[] = [
        { id: 'request', clientId: 'browser:new', name: 'New browser', expiresAt },
        {
            id: 'next',
            clientId: 'desktop:new',
            name: 'Next desktop',
            expiresAt: expiresAt + 1000,
            numberMatch: {},
        },
    ];
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/client-trust': () => ok({ id: 'desktop:trusted', trusted: true, requests, clients: [] }),
        'POST /v1/client-trust/code': ok({ code: 'ABCD-2345', expiresAt }),
        'POST /v1/client-trust/approve': ({ body }) => {
            expect(body).toEqual({ requestId: 'next', number: '057' });
            requests = requests.filter(request => request.id !== 'next');
            return ok({ ok: true });
        },
    });
    const started = backends.start(bridge);
    try {
        await started.loaded;
        store.dispose();
        store = new RootStore(new FixtureTransport(), { storage, backends });
        await store.load();
        await draw();
        await settle();

        expect(document.body.textContent).toContain('New browser');
        expect(document.body.textContent).not.toContain('Next desktop');
        expect(document.body.textContent).not.toContain('ABCD-2345');

        const showCode = buttonNamed(container, m.web_show_confirmation_code())!;
        const notice = showCode.closest('section');
        await act(async () => showCode.focus());
        await press(showCode);
        const copyCode = buttonNamed(container, 'ABCD-2345')!;
        expect(copyCode.closest('section')).toBe(notice);
        expect(document.activeElement).toBe(copyCode);
        await press(copyCode);
        expect(writeText).toHaveBeenCalledExactlyOnceWith('ABCD-2345');
        expect(bridge.request).toHaveBeenCalledWith(
            expect.objectContaining({
                method: 'POST',
                path: '/v1/client-trust/code',
                body: { requestId: 'request' },
            })
        );

        await press(buttonNamed(container, m.web_hide_sign_in()));
        expect(document.body.textContent).toContain('Next desktop');
        expect(document.body.textContent).not.toContain('New browser');
        expect(document.body.textContent).not.toContain('ABCD-2345');

        const label = m.web_confirmation_number();
        const numberInput = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        const confirm = buttonNamed(container, m.web_approve_sign_in())!;
        expect(confirm.disabled).toBe(true);
        await type(numberInput, '057');
        await press(confirm);
        expect(document.body.textContent).not.toContain('Next desktop');
        expect(numberInput.isConnected).toBe(false);
    } finally {
        started.stop();
        vi.unstubAllGlobals();
    }
});

it('reads the devices of a trusted client once, not with every change event of its connection', async () => {
    const backends = new Backends();
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/client-trust': ok({ id: 'desktop:trusted', trusted: true, requests: [], clients: [] }),
        'GET /v1/machines': ok([]),
        'GET /v1/teams': ok([]),
    });
    const reads = () => bridge.request.mock.calls.filter(([request]) => request.path === '/v1/machines').length;
    const started = backends.start(bridge);
    try {
        await started.loaded;
        store.dispose();
        store = new RootStore(new FixtureTransport(), { storage, backends });
        await store.load();
        await draw();
        await settle();
        const before = reads();
        expect(before).toBeGreaterThan(0);

        for (let index = 0; index < 3; index++) {
            await act(async () => bridge.send([{ ...CLOUD_IN }]));
            await draw();
            await settle();
        }
        expect(reads()).toBe(before);

        await act(async () => bridge.send([{ ...CLOUD_IN, status: 'unreachable' }]));
        await draw();
        await act(async () => bridge.send([{ ...CLOUD_IN }]));
        await draw();
        await settle();
        expect(reads()).toBe(before + 1);
    } finally {
        started.stop();
    }
});

it('prompts a newly signed-in client to request and enter the account confirmation code', async () => {
    const backends = new Backends();
    const request = { id: 'one-request', clientId: 'desktop:new', name: 'My Mac', expiresAt: Date.now() + 60_000 };
    let requested = false;
    let trusted = false;
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/client-trust': () =>
            ok({
                id: request.clientId,
                trusted,
                requests: requested && !trusted ? [request] : [],
                clients: [],
            }),
        'POST /v1/client-trust/request': () => {
            requested = true;
            return ok(request);
        },
        'POST /v1/client-trust/confirm': ({ body }) => {
            if ((body as { code: string }).code === 'DDDDDDDD') {
                return { ok: false, status: 400, error: 'invalid' };
            }
            expect(body).toEqual({ requestId: request.id, code: 'ABCD2345' });
            trusted = true;
            return ok({ ok: true });
        },
    });
    const started = backends.start(bridge);
    try {
        await started.loaded;
        store.dispose();
        store = new RootStore(new FixtureTransport(), { storage, backends });
        await store.load();
        await draw();
        await settle();

        const label = m.web_enter_confirmation_code();
        const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        const confirm = buttonNamed(container, m.common_confirm());
        await type(input, 'dddd-dddd');
        await press(confirm);
        const alert = container.querySelector('[role="alert"]');
        expect(alert?.textContent).toBe(m.web_invalid_confirmation_code());
        expect(input.getAttribute('aria-invalid')).toBe('true');
        expect(input.getAttribute('aria-describedby')).toBe(alert?.id);

        await type(input, 'abcd-2345');
        expect(input.hasAttribute('aria-invalid')).toBe(false);
        expect(alert?.isConnected).toBe(false);
        await press(confirm);
        await settle();

        expect(trusted).toBe(true);
        expect(input.isConnected).toBe(false);
    } finally {
        started.stop();
    }
});

it('shows the number for a new client immediately and can replace its request with a code', async () => {
    const backends = new Backends();
    const clientId = 'desktop:new';
    const expiresAt = Date.now() + 60_000;
    let pending: BackendClientTrustRequest | undefined;
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/client-trust': () =>
            ok({ id: clientId, trusted: false, requests: pending ? [pending] : [], clients: [] }),
        'POST /v1/client-trust/request': ({ body }) => {
            const { numberMatch } = body as { numberMatch: boolean };
            pending = numberMatch
                ? { id: 'matching', clientId, name: 'My Mac', expiresAt, numberMatch: { number: '071' } }
                : { id: 'legacy', clientId, name: 'My Mac', expiresAt };
            return ok(pending);
        },
    });
    const started = backends.start(bridge);
    try {
        await started.loaded;
        store.dispose();
        store = new RootStore(new FixtureTransport(), { storage, backends });
        await store.load();
        await draw();
        await settle();

        const number = container.querySelector(`code[aria-label="${m.web_confirmation_number()}"]`);
        expect(number?.textContent).toBe('071');
        await press(buttonNamed(container, m.web_use_a_code_instead()));
        expect(number?.isConnected).toBe(false);
        const enterCode = m.web_enter_confirmation_code();
        expect(container.querySelector(`input[aria-label="${enterCode}"]`)).not.toBeNull();
    } finally {
        started.stop();
    }
});

it('waits a minute before resending a browser recovery code and lets the new code be verified', async () => {
    const backends = new Backends();
    const request = {
        id: 'recovery-request',
        clientId: 'browser:new',
        name: 'Browser',
        expiresAt: Date.now() + 5 * 60_000,
    };
    let trusted = false;
    let emailsSent = 0;
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/client-trust': () =>
            ok({ id: request.clientId, trusted, requests: trusted ? [] : [request], clients: [] }),
        'POST /v1/client-trust/recovery': ({ body }) => {
            expect(body).toEqual({ requestId: request.id });
            emailsSent++;
            return ok({ ok: true });
        },
        'POST /v1/client-trust/confirm': ({ body }) => {
            expect(body).toEqual({ requestId: request.id, code: 'ABCD2345' });
            trusted = true;
            return ok({ ok: true });
        },
    });
    const started = backends.start(bridge);
    try {
        await started.loaded;
        store.dispose();
        store = new RootStore(new FixtureTransport(), { storage, backends });
        await store.load();
        vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <WebClientConfirmation />
                </RootStoreProvider>
            );
        });
        await settle();

        const send = buttonNamed(container, m.web_send_code_to_verified_email())!;
        const card = send.closest('section');
        await press(send);

        const input = container.querySelector<HTMLInputElement>(
            `input[aria-label="${m.web_email_confirmation_code()}"]`
        );
        const verify = buttonNamed(container, m.web_verify())!;
        expect(input?.closest('section')).toBe(card);
        const coolingDown = buttonNamed(container, m.web_resend_confirmation_code_in({ seconds: 60 }));
        expect(coolingDown?.disabled).toBe(true);
        await act(async () => coolingDown?.click());
        expect(emailsSent).toBe(1);
        expect(verify.disabled).toBe(true);

        await type(input!, 'wxyz-6789');
        await act(() => vi.advanceTimersByTimeAsync(59_000));
        expect(buttonNamed(container, m.web_resend_confirmation_code_in({ seconds: 1 }))?.disabled).toBe(true);
        await act(() => vi.advanceTimersByTimeAsync(1000));
        const resend = buttonNamed(container, m.web_resend_confirmation_code());
        expect(resend?.disabled).toBe(false);
        await press(resend);
        expect(emailsSent).toBe(2);
        expect(buttonNamed(container, m.web_resend_confirmation_code_in({ seconds: 60 }))?.disabled).toBe(true);
        expect(input?.value).toBe('');
        expect(verify.disabled).toBe(true);

        await type(input!, 'abcd-2345');
        await press(verify);
        expect(trusted).toBe(true);
    } finally {
        vi.useRealTimers();
        started.stop();
    }
});
