import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { ImageSession, NativeImageAdapter } from '../../engine/acp/native-images';

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const slug = (path: string) => path.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** A long name of a folder is cut and ends in seven digits of a hash. */
const CUT = /^(.{40,})-[0-9a-f]{7}$/;

/** The `assets` folder of the project the session works in, when `path` is directly in it: `<data>/projects/<the working folder as a slug>/assets`. */
function assetsOf(path: string, { env, cwd }: ImageSession): string | undefined {
    const assets = dirname(path);
    const project = dirname(assets);
    const name = basename(project);
    const homes = [
        env.CURSOR_DATA_DIR,
        env.CURSOR_CONFIG_DIR,
        join(env.HOME || env.USERPROFILE || homedir(), '.cursor'),
    ];

    if (basename(assets) !== 'assets' || !homes.some(home => home && join(home, 'projects') === dirname(project)))
        return undefined;

    let real = cwd;

    try {
        real = realpathSync(cwd);
    } catch {
        // The folder as it was given then.
    }

    const cut = CUT.exec(name)?.[1];

    return [cwd, real].map(slug).some(own => slug(name) === own || (cut !== undefined && own.startsWith(slug(cut))))
        ? assets
        : undefined;
}

/**
 * Cursor's image tool over ACP (checked on 2026.12.23): a call with `_toolName: 'generateImage'` that ends without content, then a request `cursor/generate_image` that names the file.
 */
export const cursorNativeImages: NativeImageAdapter = {
    promptOf: (_name, input) =>
        record(input) && input._toolName === 'generateImage'
            ? typeof input.description === 'string'
                ? input.description
                : ''
            : undefined,
    report: {
        method: 'cursor/generate_image',
        read(params, session) {
            if (!record(params) || typeof params.toolCallId !== 'string') return undefined;

            const path = typeof params.filePath === 'string' ? params.filePath : undefined;

            return { toolCallId: params.toolCallId, path, root: path && assetsOf(path, session) };
        },
    },
};
