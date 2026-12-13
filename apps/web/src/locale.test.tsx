import { getLocale, setLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { LocaleProvider } from '@clowdy/i18n/react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { auth } from './auth';
import { getLocaleChoice, initLocale, setLocaleChoice } from './locale';
import { saveProfile } from './profileSettings/profile';

let dispose = () => {};
afterEach(() => {
    dispose();
    localStorage.clear();
    setLocale('en');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});
it('resolves browser language, switches mounted content live and restores a saved local choice', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['es-AR']);
    localStorage.clear();
    initLocale();
    const host = document.createElement('div');
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    function Content() {
        return <span>{m.web_language()}</span>;
    }
    await act(async () =>
        root.render(
            <LocaleProvider>
                <Content />
            </LocaleProvider>
        )
    );
    expect([getLocaleChoice(), document.documentElement.lang, host.textContent]).toEqual(['system', 'es', 'Idioma']);
    await act(async () => setLocaleChoice('ru'));
    expect([localStorage.getItem('clowdy:locale'), document.documentElement.lang, host.textContent]).toEqual([
        'ru',
        'ru',
        'Язык',
    ]);
    await act(async () => initLocale());
    expect(getLocale()).toBe('ru');
    await act(async () => setLocaleChoice('system'));
    expect([getLocale(), host.textContent]).toEqual(['es', 'Idioma']);
});
it('uses the active canonical language per auth request and keeps profile locale writes additive', async () => {
    const requests: { path: string; body: unknown; headers: HeadersInit | undefined }[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        requests.push({ path, body: JSON.parse(String(init.body)), headers: init.headers });
        return Response.json({ ok: true });
    });
    setLocaleChoice('es');
    await auth('recover', { email: 'person@example.test', locale: 'xx' });
    setLocaleChoice('ru');
    await saveProfile({ preferredLocale: 'ru' }, 'csrf');
    expect(requests).toEqual([
        {
            path: '/auth/recover',
            body: { email: 'person@example.test', locale: 'es' },
            headers: { 'Accept-Language': 'es', 'Content-Type': 'application/json', 'x-clowdy-proof': '' },
        },
        {
            path: '/auth/profile',
            body: { preferredLocale: 'ru' },
            headers: {
                'Accept-Language': 'ru',
                'Content-Type': 'application/json',
                'x-clowdy-proof': '',
                'x-clowdy-csrf': 'csrf',
            },
        },
    ]);
});
