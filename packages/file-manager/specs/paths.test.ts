import { expect, it } from 'vitest';

import { isHtmlFile } from '../src/paths';

it.each(['index.html', 'docs/old.htm', 'strict.xhtml', 'docs/INDEX.HTML'])('should take %s for a web page', path => {
    expect(isHtmlFile(path)).toBe(true);
});

it.each(['html', '.html', 'page.html.ts', 'site.html/app.ts', 'page.mhtml', 'logo.svg', ''])(
    'should not take "%s" for a web page',
    path => {
        expect(isHtmlFile(path)).toBe(false);
    }
);
