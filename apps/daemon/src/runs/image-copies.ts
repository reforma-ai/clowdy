import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getChat } from '../db/chats';
import { imageExtension } from '../imageFiles';

import type { ToolImageData } from '@clowdy/protocol';
import type { Store } from '../store';

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Copies of the generated images that were not saved to a folder of the space, so the agent can look at what it made or change it again. They are kept by top-level chat, go with it, and go by
 * themselves after a week: the image itself stays in the conversation.
 */
export const imageCopiesOf = (dataDir: string, rootChatId: string) => join(dataDir, 'generated-images', rootChatId);

export async function keepImageCopy(dataDir: string, rootChatId: string, image: ToolImageData): Promise<string> {
    const folder = imageCopiesOf(dataDir, rootChatId);
    const path = join(folder, `${randomUUID()}${imageExtension(image.mimeType)}`);

    await mkdir(folder, { recursive: true });
    await writeFile(path, Buffer.from(image.data, 'base64'), { flag: 'wx' });

    return path;
}

export const dropImageCopies = (dataDir: string, rootChatId: string): Promise<void> =>
    rm(imageCopiesOf(dataDir, rootChatId), { recursive: true, force: true }).catch(() => undefined);

/** Drops the copies of chats that are gone and the ones older than a week. */
export async function pruneImageCopies(store: Store, dataDir: string, now = Date.now()): Promise<void> {
    const root = join(dataDir, 'generated-images');

    for (const chatId of await readdir(root).catch(() => [])) {
        if (!getChat(store.db, chatId)) {
            await dropImageCopies(dataDir, chatId);
            continue;
        }

        for (const name of await readdir(join(root, chatId)).catch(() => [])) {
            const path = join(root, chatId, name);
            const info = await stat(path).catch(() => undefined);

            if (info && now - info.mtimeMs > KEEP_MS) await rm(path, { force: true }).catch(() => undefined);
        }
    }
}
