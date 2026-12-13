import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

const environment = vi.hoisted(() => ({ directory: '', system: 'es-ES' }));
vi.mock('electron', () => ({ app: { getPath: () => environment.directory, getLocale: () => environment.system } }));

import { changeLocale, initLocale, localeSnapshot } from './locale';

environment.directory = mkdtempSync(join(tmpdir(), 'clowdy-locale-'));
afterAll(() => rmSync(environment.directory, { recursive: true, force: true }));

it('restores persisted language before UI and preserves other preferences', () => {
    writeFileSync(join(environment.directory, 'preferences.json'), JSON.stringify({ locale: 'ru', other: true }));
    initLocale();
    expect(localeSnapshot()).toEqual({ choice: 'ru', locale: 'ru', persisted: true });
    changeLocale('en');
    changeLocale('system');
    initLocale();
    expect(localeSnapshot()).toEqual({ choice: 'system', locale: 'es', persisted: true });
    expect(JSON.parse(readFileSync(join(environment.directory, 'preferences.json'), 'utf8'))).toEqual({
        locale: 'system',
        other: true,
    });
});

it('uses system locale when preferences are malformed', () => {
    changeLocale('ru');
    writeFileSync(join(environment.directory, 'preferences.json'), 'null');
    initLocale();
    expect(localeSnapshot()).toEqual({ choice: 'system', locale: 'es', persisted: false });
});
