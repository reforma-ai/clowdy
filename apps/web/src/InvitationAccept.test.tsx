import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { InvitationAccept } from './InvitationAccept';

let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    window.localStorage.clear();
});
async function render(signedIn: boolean, reject = false, conflict = false) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const calls: { path: string; body: unknown; csrf: string | null }[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        calls.push({
            path,
            body: JSON.parse(init.body as string),
            csrf: new Headers(init.headers).get('x-clowdy-csrf'),
        });
        return reject || (conflict && path.endsWith('/accept'))
            ? Response.json({}, { status: 409 })
            : Response.json(
                  path.endsWith('/inspect')
                      ? {
                            organization: { id: 'org', name: '<img src=x>' },
                            role: 'member',
                            spaceAccess: 'selected',
                            spaces: [{ id: 'space', name: 'Space' }],
                        }
                      : { ok: true }
              );
    });
    const accepted = vi.fn();
    const refresh = vi.fn();
    const failures: string[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => {
        act(() => root.unmount());
    };
    await act(async () => {
        root.render(
            <InvitationAccept
                token="secret"
                session={signedIn ? { backendId: 'backend', userId: 'existing', csrf: 'csrf', expiresAt: 1 } : null}
                accountName="Existing person"
                accountEmail={null}
                accountEmailUnavailable={false}
                canVerifyEmail={false}
                switchAccount={() => {}}
                pending={false}
                feedback={null}
                run={async action => {
                    try {
                        await action();
                    } catch (cause) {
                        if (!conflict) throw cause;
                        failures.push((cause as Error).message);
                    }
                }}
                refresh={refresh}
                accepted={accepted}
                dismiss={() => {}}
            />
        );
    });
    async function press(label: string) {
        await act(async () => {
            Array.from(host.querySelectorAll('button'))
                .find(button => button.textContent === label)
                ?.click();
        });
    }
    async function input(label: string, value: string) {
        await act(async () => {
            const field = host.querySelector(`input[aria-label="${label}"]`)!;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
            field.dispatchEvent(new Event('input', { bubbles: true }));
        });
    }
    return { host, calls, press, input, accepted, refresh, failures };
}
it('accepts only after explicit consent as the authenticated account with CSRF', async () => {
    const flow = await render(true);
    expect(flow.calls.map(call => call.path)).toEqual(['/auth/invitations/inspect']);
    expect(flow.host.querySelector('img')).toBeNull();
    await flow.press('Accept invitation');
    expect(flow.calls[1]).toEqual({ path: '/auth/invitations/accept', body: { token: 'secret' }, csrf: 'csrf' });
    expect(flow.accepted).toHaveBeenCalledExactlyOnceWith('<img src=x>');
    expect(flow.host.textContent).toContain('Existing person');
});
it('offers invitation-only creation and signs in after successful registration', async () => {
    const flow = await render(false);
    await flow.press('Create an account');
    await flow.input('Name', 'Person');
    await flow.input('Login', 'person');
    await flow.input('Password', 'long-password-value');
    await act(async () => {
        flow.host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(flow.calls[1]).toEqual({
        path: '/auth/invitations/register',
        body: { token: 'secret', name: 'Person', login: 'person', password: 'long-password-value' },
        csrf: null,
    });
    expect(flow.accepted).not.toHaveBeenCalled();
    expect(flow.host.querySelector<HTMLInputElement>('input[type=password]')!.value).toBe('');
    await flow.input('Password', 'long-password-value');
    await act(async () => {
        flow.host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(flow.calls[2]!.path).toBe('/auth/login');
    expect(flow.refresh).toHaveBeenCalledOnce();
    expect(flow.accepted).toHaveBeenCalledOnce();
});
it('does not offer acceptance or registration for an unavailable invitation', async () => {
    const flow = await render(true, true);
    expect(flow.host.querySelector('[role=alert]')).not.toBeNull();
    expect(flow.host.querySelector('form')).toBeNull();
    expect(flow.calls).toHaveLength(1);
    expect(flow.host.querySelectorAll('button')).toHaveLength(1);
});

it('signs into an existing identity before offering explicit acceptance', async () => {
    const flow = await render(false);
    await flow.input('Login', 'existing');
    await flow.input('Password', 'long-password-value');
    await act(async () => {
        flow.host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(flow.calls.map(call => call.path)).toEqual(['/auth/invitations/inspect', '/auth/login']);
    expect(flow.accepted).not.toHaveBeenCalled();
    expect(flow.refresh).toHaveBeenCalledOnce();
});

it('explains a refused acceptance instead of blaming the connection', async () => {
    const flow = await render(true, false, true);
    await flow.press('Accept invitation');
    expect({ accepted: flow.accepted.mock.calls.length, failures: flow.failures }).toEqual({
        accepted: 0,
        failures: ['This account is already in <img src=x>, or the invitation is no longer valid'],
    });
});
