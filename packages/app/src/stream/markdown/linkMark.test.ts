import { describe, expect, it } from 'vitest';

import { linkMark } from './linkMark';

describe('linkMark', () => {
    it.each([
        ['https://github.com/reforma-ai/clowdy/pull/62', 'GitHub'],
        ['https://gist.github.com/acme/snippet', 'GitHub'],
        ['https://clowdy.github.io/docs', 'GitHub'],
        ['https://gitlab.com/group/project', 'GitLab'],
        ['https://bitbucket.org/team/repo', 'Bitbucket'],
        ['https://codeberg.org/forgejo/forgejo', 'Codeberg'],
        ['https://www.figma.com/design/abc', 'Figma'],
        ['https://linear.app/clowdy/issue/CLO-1', 'Linear'],
        ['https://www.notion.so/A-page', 'Notion'],
        ['https://acme.notion.site/Doc', 'Notion'],
        ['https://clowdy.slack.com/archives/C1', 'Slack'],
        ['https://www.npmjs.com/package/vite', 'npm'],
        ['https://registry.npmjs.org/vite', 'npm'],
    ])('names %s as %s', (href, name) => {
        expect(linkMark(href)?.name).toBe(name);
    });

    it.each([
        'https://example.com/docs',
        'https://notgithub.com/a',
        'https://github.com.evil.test/a',
        'https://github.evil.com/a',
        'http://github.com/acme/clowdy',
        'https://raw.githubusercontent.com/acme/repo/main/a.ts',
    ])('draws nothing for %s', href => {
        expect(linkMark(href)).toBeUndefined();
    });
});
