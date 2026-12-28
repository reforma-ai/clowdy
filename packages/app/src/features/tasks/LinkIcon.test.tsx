// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';

import { siteIcons } from '../browser/siteIcons';
import { LinkIcon } from './LinkIcon';

const draw = (href: string | undefined, isPullRequest = false) =>
    renderToStaticMarkup(<LinkIcon href={href} isPullRequest={isPullRequest} />);

afterEach(() => siteIcons.clear());

describe('LinkIcon', () => {
    it('draws the logo of a service the app knows, also for a pull request', () => {
        expect(draw('https://github.com/acme/app/pull/7', true)).toContain('data-service="GitHub"');
        expect(draw('https://git.example.com/acme/app/-/merge_requests/7', true)).toContain('data-service="GitLab"');
        expect(draw('https://git.example.com/acme/web/app/-/pipelines/7')).toContain('data-service="GitLab"');
        expect(draw('https://www.figma.com/design/abc')).toContain('data-service="Figma"');
    });

    it('draws the icon a site showed in the browser, and a mark of the kind of link before that', () => {
        const link = draw('https://example.com/report');
        const request = draw('https://git.example.com/acme/app/pullrequest/7', true);
        expect(link).toContain('<svg');
        expect(request).not.toBe(link);
        expect(draw(undefined)).toBe(link);

        siteIcons.remember('https://example.com/', 'data:image/png;base64,AA==');
        expect(draw('https://example.com/report')).toContain('src="data:image/png;base64,AA=="');
    });
});
