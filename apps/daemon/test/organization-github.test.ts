import { afterAll, afterEach, expect, test } from 'bun:test';

import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, git } from './helpers';
import { organizationDevice } from './organization-github-fixture';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

test('an automation chat commits, pushes, opens, comments on and merges a pull request with nobody signed in', async () => {
    const d = await organizationDevice();
    const { sh, path } = await d.chat();
    const branch = git(path, 'branch', '--show-current');

    expect(await sh('echo done > work.txt && git add . && git commit -qm "Do the work"')).toMatchObject({ code: 0 });
    expect(git(path, 'log', '-1', '--format=%an <%ae>, %cn <%ce>')).toBe(
        'Automations <noreply@clowdy.app>, Automations <noreply@clowdy.app>'
    );
    expect(await sh('git push -u origin HEAD')).toMatchObject({
        code: 0,
        stderr: expect.stringContaining(`Pushed ${branch} to origin/${branch}`),
    });
    expect(d.remoteTip(branch)).toBe(git(path, 'rev-parse', 'HEAD'));
    expect(await sh('git fetch')).toMatchObject({ code: 0, stderr: 'Fetched origin\n' });

    const opened = await sh('clowdy git pr-create --title "The work" --body "Checked by hand" --json');
    expect(opened).toMatchObject({ code: 0 });
    expect(JSON.parse(opened.stdout).result).toMatchObject({
        url: 'https://github.com/acme/app/pull/1',
        branch,
        base: 'main',
    });
    expect(d.organization.pulls[0]).toMatchObject({ title: 'The work', head: branch, base: 'main' });
    expect(JSON.parse((await sh('clowdy git pr-list --json')).stdout).result.pullRequests).toHaveLength(1);

    expect(await sh('clowdy git pr-comment 1 --body "Looked at it"')).toMatchObject({ code: 0 });
    expect(d.organization.pulls[0]!.comments).toEqual(['Looked at it']);
    expect(await sh('clowdy git pr-merge 1 --sha $(git rev-parse HEAD) --method merge')).toMatchObject({ code: 0 });
    expect(d.organization.pulls[0]!.merged).toBe(true);

    // Each token had one repository and only what its operation needs, and none is left.
    expect(d.organization.alive()).toEqual([]);
    expect(new Set([...d.organization.tokens.values()].map(({ permissions }) => JSON.stringify(permissions)))).toEqual(
        new Set(
            [
                { contents: 'read' },
                { contents: 'write' },
                { contents: 'read', pull_requests: 'write' },
                { pull_requests: 'read' },
                { pull_requests: 'write' },
            ].map(each => JSON.stringify(each))
        )
    );
}, 60_000);
