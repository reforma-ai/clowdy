import { setLocale } from '@clowdy/i18n';
import { delegationProfiles, delegationRoleMessages } from '@clowdy/protocol';
import { afterEach, describe, expect, it } from 'vitest';

import { TransportError } from '../daemon/transport';
import { displayError, i18nDaemon } from './i18nDaemon';
import { localizedRunReason } from './runStatus';
import { describeRemaining, formatFullTime } from './time';

afterEach(() => setLocale('en'));

describe('daemon display adapter', () => {
    it.each([
        { descriptor: undefined },
        { descriptor: { key: 'missing' } },
        { descriptor: { key: 'toString' } },
        { descriptor: { key: 'desktop_language' } },
        { descriptor: { key: 'daemon_provider_start', values: { name: {} } } },
        { descriptor: { key: 'daemon_provider_start' } },
        { descriptor: { key: 'daemon_provider_start', values: { name: null } } },
    ])('keeps the legacy text when the descriptor is unavailable or invalid (%j)', ({ descriptor }) => {
        expect(i18nDaemon('English fallback', descriptor)).toBe('English fallback');
    });

    it('interpolates validated primitives and keeps transport comparison values unchanged', () => {
        const error = new TransportError('Original failure', 403, undefined, { reason: 'auth' }, undefined, {
            key: 'daemon_provider_start',
            values: { name: 'Codex' },
        });
        expect(displayError(error)).toBe('Could not start Codex');
        expect(error.message).toBe('Original failure');
        expect(error.status).toBe(403);
        expect(error.details).toEqual({ reason: 'auth' });
    });

    it('formats usage reset times with the current locale on every display', () => {
        const until = Date.UTC(2026, 11, 13, 12, 30);
        const descriptor = { key: 'daemon_usage_limit', values: { engine: 'Codex', until } };
        for (const locale of ['en', 'es', 'ru'] as const) {
            setLocale(locale);
            expect(i18nDaemon('fallback', descriptor)).toContain(
                new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(until)
            );
        }
        expect(i18nDaemon('fallback', { ...descriptor, values: { engine: 'Codex', until: 'yesterday' } })).toBe(
            'fallback'
        );
    });
});

it('resolves built-in delegation metadata at display time and retains custom wording', () => {
    const profile = delegationProfiles({}).find(role => role.id === 'research')!;
    const descriptor = delegationRoleMessages(profile).labelMessage;
    setLocale('es');
    expect(i18nDaemon(profile.label, descriptor)).toBe('Investigación');
    setLocale('ru');
    expect(i18nDaemon(profile.label, descriptor)).not.toBe(profile.label);
    const custom = { ...profile, label: 'My research role', description: 'My wording' };
    expect(delegationRoleMessages(custom)).toEqual({});
});

it('shows the question instead of the background run reason', () => {
    setLocale('es');
    expect(
        localizedRunReason({
            status: 'waiting_background',
            awaitingUser: true,
            statusReason: 'Daemon restarted',
            statusReasonMessage: { key: 'daemon_restart_reason' },
        })
    ).toBe('Esperando tu respuesta');
});

it('updates date labels and spoken duration plurals after locale changes', () => {
    const at = Date.UTC(2026, 11, 13, 12);
    setLocale('es');
    expect(formatFullTime(at)).toContain('diciembre');
    expect(describeRemaining(2 * 60000)).toBe('2 minutos');
    setLocale('ru');
    expect(formatFullTime(at)).toContain('декабря');
    expect(describeRemaining(2 * 60000)).toBe('2 минуты');
});
