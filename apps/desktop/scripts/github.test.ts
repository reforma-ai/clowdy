import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';

import { collectReleasePages, listReleases } from './github';
import { decideOta } from './publish-ota';
import { decideShell, newestShell } from './release-shell';

test('finds published and draft shells behind hundreds of server releases', async () => {
    const server = Array.from({ length: 205 }, (_, i) => ({
        tagName: `server-${i + 1}`,
        isDraft: false,
        isPrerelease: true,
    }));
    const releases = [
        ...server,
        { tagName: 'v0.2.0', isDraft: false, isPrerelease: false },
        { tagName: 'v0.3.0', isDraft: true, isPrerelease: false },
    ];
    const found = await collectReleasePages(async page => releases.slice((page - 1) * 100, page * 100));
    expect(newestShell(found)).toBe('0.2.0');
    expect(
        decideOta({
            bundle: { version: 500, minShell: '0.2.0', protocol: 1 },
            releases: found,
            shellChanged: false,
            published: 499,
        }).decision
    ).toBe('publish');
    expect(decideShell({ version: '0.1.0', releases: found }).decision).toBe('fail');
    expect(found).toEqual(releases);
});

test.skipIf(process.platform === 'win32')('requests every API page with the selected repository', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-gh-'));
    const oldPath = process.env.PATH;
    const oldRepo = process.env.GITHUB_REPOSITORY;
    try {
        const gh = path.join(dir, 'gh');
        writeFileSync(
            gh,
            `#!/bin/sh
[ "$GH_REPO" = "example/project" ] || exit 11
[ "$1" = api ] || exit 12
case "$*" in *--repo*) exit 13;; esac
case "$2" in *page=1) printf '%s' '${JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ tag_name: `server-${i}`, draft: false, prerelease: true })))}';; *page=2) printf '%s' '[{"tag_name":"v0.2.0","draft":false,"prerelease":false}]';; *) exit 14;; esac
`
        );
        chmodSync(gh, 0o755);
        process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
        process.env.GITHUB_REPOSITORY = 'example/project';
        const releases = await listReleases();
        expect([releases.length, newestShell(releases)]).toEqual([101, '0.2.0']);
    } finally {
        process.env.PATH = oldPath;
        if (oldRepo === undefined) delete process.env.GITHUB_REPOSITORY;
        else process.env.GITHUB_REPOSITORY = oldRepo;
        rmSync(dir, { recursive: true, force: true });
    }
});
