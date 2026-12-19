import { firstString } from './toolView';

import type { StreamItemBody } from '@clowdy/protocol';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

/** Image viewing calls are separate from image generation and other image-producing tools. */
export function isImageView(call: ToolBody): boolean {
    const name = call.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const path = firstString(call.input, ['path', 'file_path', 'file', 'filePath', 'Path']);

    return (
        name === 'viewimage' ||
        (['read', 'readfile', 'view'].includes(name) &&
            (call.images !== undefined ||
                Boolean(call.imageError) ||
                Boolean(path && /\.(png|jpe?g|gif|webp)$/i.test(path))))
    );
}
