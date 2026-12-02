import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withResultFiles } from '../src/engine/tool-result';
import { collect, PROTOCOLS, rig, textOf, tool } from './acp-helpers';

import type { Rig } from './acp-helpers';

let current: Rig | undefined;
afterEach(() => {
    current?.stop();
    current = undefined;
});

describe('question image result through ACP elicitation and MCP', () => {
    for (const protocol of PROTOCOLS) {
        test.each([true, false])(`${protocol} forwards images only for a capable agent: %s`, async capable => {
            const dir = mkdtempSync(join(tmpdir(), 'clowdy-elicitation-image-'));
            const path = join(dir, 'answer.png');
            const log = join(dir, 'tool-blocks');
            const png = Buffer.from(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=',
                'base64'
            );
            writeFileSync(path, png);
            try {
                current = rig({
                    protocol,
                    elicitation: true,
                    agentEnv: {
                        FAKE_ACP_ELICIT: '1',
                        FAKE_ACP_IMAGES: capable ? '1' : '0',
                        FAKE_ACP_TOOL_IMAGE_LOG: log,
                    },
                });
                const answer = { answer: `See ${path}` };
                const { session } = current.start(
                    'call ask_user {"title":"Choose?","options":[{"id":"a","label":"A"}]}',
                    {
                        tools: [
                            tool('ask_user', async () =>
                                withResultFiles(answer, [{ path, mediaType: 'image/png', size: png.length }])
                            ),
                        ],
                    }
                );
                const events = await collect(session);
                await session.close();
                const digest = createHash('sha256').update(png).digest('hex');
                expect(JSON.parse(readFileSync(log, 'utf8').trim())).toEqual(
                    capable ? ['text', 'text', `image:${digest}`] : ['text']
                );
                expect(textOf(events)).toContain(JSON.stringify(answer));
                expect(textOf(events)).not.toContain(png.toString('base64'));
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });
    }
});
