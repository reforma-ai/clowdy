import { expect, test } from 'bun:test';
import { PREVIOUS_ADDRESSES_REVISION } from '@clowdy/protocol';

import { foldersForPeer } from '../src/backend/workspace/previousAddresses';

import type { TunnelPeer } from '../src/backend/workspace/authorization';

const peer = (workspaceRevision?: number) => ({ data: { workspaceRevision } }) as TunnelPeer;
const url = 'https://git.example.test/owner/repo.git';
const folders: { id: string; path: string; git: { url: string; previous?: string[] } | null }[] = [
    { id: 'a', path: '/a', git: { url, previous: ['https://example.test/owner/repo.git'] } },
    { id: 'b', path: '/b', git: null },
];

test('only a device that knows the former addresses of a repository gets them', () => {
    const present = [
        { id: 'a', path: '/a', git: { url } },
        { id: 'b', path: '/b', git: null },
    ];
    expect(foldersForPeer(peer(PREVIOUS_ADDRESSES_REVISION), folders)).toEqual(folders);
    expect(foldersForPeer(peer(PREVIOUS_ADDRESSES_REVISION - 1), folders)).toEqual(present);
    expect(foldersForPeer(peer(), folders)).toEqual(present);
});
