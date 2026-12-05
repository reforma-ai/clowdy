import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { readChromiumCookies } from './chromium-cookies';
import { BrowserImportError } from './cookie-database';
import { readFirefoxCookieData } from './firefox-cookies';
import { readSafariCookies } from './safari-cookies';

import type { Session } from 'electron';
import type { BrowserImportProfile, BrowserImportResult, BrowserSiteStorageResult } from '../../../shared/browser';
import type { SecretCommandRunner } from './chromium-keys';

type Source = {
    id: string;
    browser: string;
    profile: string;
    path: string;
    engine: 'chromium' | 'firefox' | 'safari';
    service?: string;
    account?: string;
    hasCookies?: boolean;
};
type Chromium = { name: string; segments: string[]; service: string; account: string };
const CHROMIUM: Chromium[] = [
    { name: 'Google Chrome', segments: ['Google', 'Chrome'], service: 'Chrome Safe Storage', account: 'Chrome' },
    { name: 'Chromium', segments: ['Chromium'], service: 'Chromium Safe Storage', account: 'Chromium' },
    { name: 'Dia', segments: ['Dia', 'User Data'], service: 'Dia Safe Storage', account: 'Dia' },
    { name: 'Arc', segments: ['Arc', 'User Data'], service: 'Arc Safe Storage', account: 'Arc' },
    { name: 'Brave', segments: ['BraveSoftware', 'Brave-Browser'], service: 'Brave Safe Storage', account: 'Brave' },
    {
        name: 'Microsoft Edge',
        segments: ['Microsoft Edge'],
        service: 'Microsoft Edge Safe Storage',
        account: 'Microsoft Edge',
    },
    { name: 'Vivaldi', segments: ['Vivaldi'], service: 'Vivaldi Safe Storage', account: 'Vivaldi' },
    { name: 'Opera', segments: ['com.operasoftware.Opera'], service: 'Opera Safe Storage', account: 'Opera' },
];

async function fileExists(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isFile();
    } catch (error) {
        return !(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
    }
}

async function directoryExists(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isDirectory();
    } catch {
        return false;
    }
}

function sourceId(browser: string, path: string): string {
    return createHash('sha256').update(browser).update('\0').update(path).digest('hex');
}

/** Profile discovery exposes names and opaque ids; paths and cookie values stay in main. */
export class BrowserImportService {
    readonly #home: string;
    readonly #platform: NodeJS.Platform;
    readonly #session: Pick<Session, 'cookies'>;
    readonly #appData: string | undefined;
    readonly #secretCommand: SecretCommandRunner | undefined;
    readonly #siteStorage:
        | ((profile: string, engine: 'firefox' | 'chromium') => Promise<BrowserSiteStorageResult>)
        | undefined;
    #sources = new Map<string, Source>();
    #running = false;
    readonly #idleWaiters = new Set<() => void>();

    constructor(
        session: Pick<Session, 'cookies'>,
        options: {
            home?: string;
            platform?: NodeJS.Platform;
            appData?: string;
            secretCommand?: SecretCommandRunner;
            siteStorage?: (profile: string, engine: 'firefox' | 'chromium') => Promise<BrowserSiteStorageResult>;
        } = {}
    ) {
        this.#session = session;
        this.#home = options.home ?? homedir();
        this.#platform = options.platform ?? process.platform;
        this.#appData = options.appData ?? process.env.APPDATA;
        this.#secretCommand = options.secretCommand;
        this.#siteStorage = options.siteStorage;
    }

    get busy(): boolean {
        return this.#running;
    }

    whenIdle(): Promise<void> {
        if (!this.#running) return Promise.resolve();
        return new Promise(resolve => this.#idleWaiters.add(resolve));
    }

    async list(): Promise<BrowserImportProfile[]> {
        const sources: Source[] = [];
        const add = (
            browser: string,
            profile: string,
            path: string,
            engine: Source['engine'],
            service?: string,
            account?: string,
            hasCookies?: boolean
        ) => {
            sources.push({
                id: sourceId(browser, path),
                browser,
                profile: profile.slice(0, 128),
                path,
                engine,
                service,
                account,
                hasCookies,
            });
        };
        if (this.#platform === 'darwin') {
            const support = join(this.#home, 'Library', 'Application Support');
            for (const browser of CHROMIUM) {
                const root = join(support, ...browser.segments);
                let names: string[];
                try {
                    names = await readdir(root);
                } catch {
                    continue;
                }
                let labels: Record<string, { name?: string }> = {};
                try {
                    labels = JSON.parse(await readFile(join(root, 'Local State'), 'utf8')).profile?.info_cache ?? {};
                } catch {
                    /* No profile labels */
                }
                const profiles = names.filter(name => name === 'Default' || /^Profile \d+$/.test(name));
                if (profiles.length === 0) profiles.push('.');
                for (const profile of profiles) {
                    const dir = join(root, profile);
                    const candidates = [join(dir, 'Network', 'Cookies'), join(dir, 'Cookies')];
                    for (const path of candidates)
                        if (await fileExists(path)) {
                            const name =
                                typeof labels[profile]?.name === 'string'
                                    ? labels[profile].name!
                                    : profile === '.'
                                      ? 'Default'
                                      : profile;
                            add(browser.name, name, path, 'chromium', browser.service, browser.account);
                            break;
                        }
                }
            }
            add(
                'Safari',
                'Default',
                join(
                    this.#home,
                    'Library',
                    'Containers',
                    'com.apple.Safari',
                    'Data',
                    'Library',
                    'Cookies',
                    'Cookies.binarycookies'
                ),
                'safari'
            );
        }
        const firefoxRoot =
            this.#platform === 'darwin'
                ? join(this.#home, 'Library', 'Application Support', 'Firefox')
                : this.#platform === 'win32' && this.#appData
                  ? join(this.#appData, 'Mozilla', 'Firefox')
                  : undefined;
        if (firefoxRoot) {
            try {
                const ini = await readFile(join(firefoxRoot, 'profiles.ini'), 'utf8');
                for (const section of ini.split(/^\s*\[/m).slice(1)) {
                    if (!section.startsWith('Profile')) continue;
                    const fields = Object.fromEntries(
                        section.split(/\r?\n/).map(line => {
                            const i = line.indexOf('=');
                            return i < 0 ? ['', ''] : [line.slice(0, i), line.slice(i + 1)];
                        })
                    );
                    if (!fields.Path) continue;
                    const dir =
                        fields.IsRelative === '0' && isAbsolute(fields.Path)
                            ? fields.Path
                            : resolve(firefoxRoot, fields.Path);
                    const path = join(dir, 'cookies.sqlite');
                    const hasCookies = await fileExists(path);
                    if (hasCookies || (await directoryExists(join(dir, 'storage', 'default'))))
                        add('Firefox', fields.Name || 'Default', path, 'firefox', undefined, undefined, hasCookies);
                }
            } catch {
                /* Firefox has no readable profile list */
            }
        }
        this.#sources = new Map(sources.map(source => [source.id, source]));
        return sources.map(({ id, browser, profile }) => ({ id, browser, profile }));
    }

    async import(id: unknown): Promise<BrowserImportResult> {
        if (this.#running) return { ok: false, reason: 'busy' };
        if (typeof id !== 'string' || !this.#sources.has(id)) return { ok: false, reason: 'unavailable' };
        const source = this.#sources.get(id)!;
        this.#running = true;
        try {
            const result =
                source.engine === 'chromium'
                    ? await readChromiumCookies(
                          {
                              cookieDatabasePath: source.path,
                              keychainService: source.service,
                              keychainAccount: source.account,
                              linuxSecretApplication: undefined,
                              platform: this.#platform,
                          },
                          this.#secretCommand
                      )
                    : source.engine === 'firefox'
                      ? source.hasCookies === false
                          ? { cookies: [], undecryptable: 0 }
                          : await readFirefoxCookieData(source.path)
                      : { cookies: await readSafariCookies(source.path), undecryptable: 0 };
            let imported = 0;
            let skipped = result.undecryptable;
            for (const cookie of result.cookies) {
                if (cookie.expirationDate !== undefined && cookie.expirationDate <= Date.now() / 1000) {
                    skipped++;
                    continue;
                }
                try {
                    await this.#session.cookies.set({
                        url: cookie.url,
                        name: cookie.name,
                        value: cookie.value,
                        ...(cookie.domain === undefined ? {} : { domain: cookie.domain }),
                        path: cookie.path,
                        secure: cookie.secure,
                        httpOnly: cookie.httpOnly,
                        ...(cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate }),
                        sameSite: cookie.sameSite,
                    });
                    imported++;
                } catch {
                    skipped++;
                }
            }
            if (imported > 0) {
                try {
                    await this.#session.cookies.flushStore();
                } catch {
                    return { ok: false, reason: 'saveFailed', imported, skipped };
                }
            }
            const siteStorage =
                source.engine !== 'safari' && this.#siteStorage
                    ? await this.#siteStorage(
                          source.engine === 'chromium' && basename(dirname(source.path)) === 'Network'
                              ? dirname(dirname(source.path))
                              : dirname(source.path),
                          source.engine
                      ).catch(() => ({
                          status: 'failed' as const,
                          imported: 0,
                          skipped: 0,
                          skippedOrigins: 0,
                      }))
                    : undefined;
            return { ok: true, imported, skipped, ...(siteStorage && { siteStorage }) };
        } catch (error) {
            const reason = error instanceof BrowserImportError ? error.reason : 'readFailed';
            return {
                ok: false,
                reason:
                    reason === 'needsFullDiskAccess' ||
                    reason === 'needsKeychainApproval' ||
                    reason === 'unsupportedPlatform'
                        ? reason
                        : 'readFailed',
            };
        } finally {
            this.#running = false;
            for (const resolve of this.#idleWaiters) resolve();
            this.#idleWaiters.clear();
        }
    }
}
