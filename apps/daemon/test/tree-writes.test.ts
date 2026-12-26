import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getProject } from '../src/db/projects';
import { changedFiles } from '../src/git/state';
import { routeChangesTrees } from '../src/http/treeWrites';
import { cleanTempDirs, startHarness } from './helpers';

import type { Command } from '@clowdy/protocol';
import type { Harness } from './helpers';

let h: Harness;

beforeEach(async () => {
    h = await startHarness();
});

afterEach(() => h.stop());
afterAll(cleanTempDirs);

async function send(type: Command['type'], fields: Record<string, unknown>): Promise<void> {
    const response = await h.fetch('/v1/commands', {
        method: 'POST',
        body: JSON.stringify({ requestId: crypto.randomUUID(), type, ...fields }),
    });

    expect(await response.json()).toMatchObject({ ok: true });
}

test('a rename keeps the counts of the worktrees, and a write that may touch a tree forgets them', async () => {
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const root = project.path;
    const before = await changedFiles(root);

    writeFileSync(join(root, 'made-outside.txt'), 'new\n');

    await send('chat.rename', { chatId: chat.id, title: 'Renamed' });
    expect(await changedFiles(root)).toBe(before);

    // Not on the list of harmless commands, whatever it does.
    await send('chat.setArchived', { chatId: chat.id, archived: true });
    expect(await changedFiles(root)).toBe(before + 1);

    writeFileSync(join(root, 'made-outside-too.txt'), 'new\n');

    // Even a write that fails: it may have changed something first.
    await h.fetch(`/v1/projects/${project.id}/git/merge`, { method: 'POST', body: '{}' });
    expect(await changedFiles(root)).toBe(before + 2);
});

test('a commit forgets the counts of its own tree and keeps the others', async () => {
    const [one, other] = [h.openRepo('one'), h.openRepo('other')];

    writeFileSync(join(one.path, 'made-outside.txt'), 'new\n');
    expect([await changedFiles(one.path), await changedFiles(other.path)]).toEqual([1, 0]);
    writeFileSync(join(other.path, 'made-outside.txt'), 'new\n');

    const folderId = getProject(h.store.db, one.id)?.folders[0]?.id;
    const answer = await h.fetch(`/v1/projects/${one.id}/git/commit`, {
        method: 'POST',
        body: JSON.stringify({ folderId, message: 'Add a file', paths: ['made-outside.txt'] }),
    });

    expect(answer.status).toBe(200);
    expect([await changedFiles(one.path), await changedFiles(other.path)]).toEqual([0, 0]);
});

test('a route nobody named forgets the counts', () => {
    expect(routeChangesTrees('PUT', '/v1/projects/p/chat-read')).toBe(false);
    expect(routeChangesTrees('POST', '/v1/projects/p/fs/search')).toBe(false);
    expect(routeChangesTrees('POST', '/v1/projects/p/fs/delete')).toBe(true);
    expect(routeChangesTrees('POST', '/v1/projects/p/git/message/apply')).toBe(true);
    expect(routeChangesTrees('POST', '/v1/projects/p/made-tomorrow')).toBe(true);
});
