import { PREVIOUS_ADDRESSES_REVISION } from '@clowdy/protocol';

import type { TunnelPeer } from './authorization';

/**
 * The folders as the device of `peer` can take them. An older one refuses a request with a field it does not know, or takes the former addresses for a part of the source of its
 * checkout, so it gets the present address only. Its clones keep the former one.
 */
export function foldersForPeer<T extends { git: { url: string } | null }>(
    peer: TunnelPeer,
    folders: readonly T[]
): readonly T[] {
    if ((peer.data.workspaceRevision ?? 0) >= PREVIOUS_ADDRESSES_REVISION) return folders;
    return folders.map(folder => ({ ...folder, git: folder.git && { url: folder.git.url } }));
}
