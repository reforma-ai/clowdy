import { expect, test } from 'bun:test';

import { resolveTaskFilePaths } from '../src/cli/task-files';

test.skipIf(process.platform === 'win32')(
    'the image command names files from the folder of the shell, and attachments by their ID',
    () => {
        const input = { prompt: 'a/b', reference: ['./a.png', '/b.png', 'att_01ABC'], save: 'art/' };

        resolveTaskFilePaths('image_generate', input, '/work/app');
        expect(input).toEqual({
            prompt: 'a/b',
            reference: ['/work/app/a.png', '/b.png', 'att_01ABC'],
            save: '/work/app/art/',
        });
    }
);
