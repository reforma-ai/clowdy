// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';

import { readSiteIcons, SITE_ICON_MAX_CHARS, SITE_ICON_MAX_SITES, siteIcons, siteOriginOf } from './siteIcons';

const ICON = 'data:image/png;base64,iVBORw0KGgo=';
const OTHER = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=';
const KEY = 'clowdy:browser:site-icons';

beforeEach(() => {
    localStorage.clear();
    siteIcons.clear();
});

describe('siteOriginOf', () => {
    it('names the site of a web address, port included, and nothing for any other address', () => {
        expect(siteOriginOf('https://reforma.ai/docs?x=1#top')).toBe('https://reforma.ai');
        expect(siteOriginOf('http://localhost:3000/path')).toBe('http://localhost:3000');
        expect(siteOriginOf('about:blank')).toBeUndefined();
        expect(siteOriginOf('file:///tmp/a.html')).toBeUndefined();
        expect(siteOriginOf('not an address')).toBeUndefined();
        expect(siteOriginOf(null)).toBeUndefined();
    });
});

describe('the icons of the sites that were opened', () => {
    it('keep what a page showed for its site, and give it for any address of that site', () => {
        siteIcons.remember('https://reforma.ai/pricing', ICON);

        expect(siteIcons.iconOf('https://reforma.ai')).toBe(ICON);
        expect(siteIcons.iconOf('https://reforma.ai/docs/guide?x=1')).toBe(ICON);
        expect(siteIcons.iconOf('https://app.reforma.ai')).toBeUndefined();
        expect(siteIcons.iconOf('http://reforma.ai')).toBeUndefined();
        expect(siteIcons.iconOf(null)).toBeUndefined();
    });

    it('replace the icon of a site that changed it', () => {
        siteIcons.remember('https://reforma.ai', ICON);
        siteIcons.remember('https://reforma.ai/next', OTHER);

        expect(siteIcons.iconOf('https://reforma.ai')).toBe(OTHER);
        expect(siteIcons.icons.size).toBe(1);
    });

    it('take no address that is not a web page, no icon that is not an image and none that is too large', () => {
        siteIcons.remember('about:blank', ICON);
        siteIcons.remember('https://reforma.ai', 'https://reforma.ai/favicon.ico');
        siteIcons.remember('https://reforma.ai', 'data:text/html;base64,PGI+');
        siteIcons.remember('https://big.example', `data:image/png;base64,${'A'.repeat(SITE_ICON_MAX_CHARS)}`);

        expect(siteIcons.icons.size).toBe(0);
        expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('give way, the site opened longest ago first, past the most that is kept', () => {
        for (let index = 0; index <= SITE_ICON_MAX_SITES; index++)
            siteIcons.remember(`https://site-${index}.example`, ICON);

        expect(siteIcons.icons.size).toBe(SITE_ICON_MAX_SITES);
        expect(siteIcons.iconOf('https://site-0.example')).toBeUndefined();
        expect(siteIcons.iconOf(`https://site-${SITE_ICON_MAX_SITES}.example`)).toBe(ICON);

        // A site that is opened again is the newest, so it is not the next to go.
        siteIcons.remember('https://site-1.example', OTHER);
        siteIcons.remember('https://another.example', ICON);

        expect(siteIcons.iconOf('https://site-1.example')).toBe(OTHER);
        expect(siteIcons.iconOf('https://site-2.example')).toBeUndefined();
    });

    it('are kept on this device and read back, and what is stored that is not an icon is dropped', () => {
        siteIcons.remember('https://reforma.ai', ICON);
        siteIcons.remember('http://localhost:3000', OTHER);

        expect(readSiteIcons(localStorage)).toEqual([
            ['https://reforma.ai', ICON],
            ['http://localhost:3000', OTHER],
        ]);

        localStorage.setItem(
            KEY,
            JSON.stringify([
                ['https://reforma.ai', ICON],
                ['https://reforma.ai/with-a-path', ICON],
                ['https://a.example', 'javascript:alert(1)'],
                ['https://b.example'],
                'text',
            ])
        );

        expect(readSiteIcons(localStorage)).toEqual([['https://reforma.ai', ICON]]);

        localStorage.setItem(KEY, '{not json');

        expect(readSiteIcons(localStorage)).toEqual([]);
    });

    it('are taken from the tabs a browser state names, those that have an icon', () => {
        siteIcons.rememberTabs([
            { url: 'https://reforma.ai/x', favicon: ICON },
            { url: 'https://no-icon.example' },
            { url: 'about:blank', favicon: OTHER },
        ]);

        expect([...siteIcons.icons]).toEqual([['https://reforma.ai', ICON]]);
    });

    it('are all forgotten at once', () => {
        siteIcons.remember('https://reforma.ai', ICON);
        siteIcons.clear();

        expect(siteIcons.icons.size).toBe(0);
        expect(localStorage.getItem(KEY)).toBeNull();
    });
});
