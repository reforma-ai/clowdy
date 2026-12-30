import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PREVIEW_FRAME_PATH } from '@clowdy/protocol/previewFrame';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { sha256 } from './bundleManifest';
import { CONTENT_SECURITY_POLICY, createProtocolHandler } from './protocol';
import { APP_ORIGIN } from './security';

const encoder = new TextEncoder();

describe('createProtocolHandler', () => {
    let root: string;

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'clowdy-renderer-'));
        await mkdir(path.join(root, 'assets'));
        await mkdir(path.join(root, 'opendil'));
        await writeFile(path.join(root, 'index.html'), 'page');
        await writeFile(path.join(root, 'assets/app.js'), 'app');
        await writeFile(path.join(root, 'opendil/frame.html'), 'frame');
        await writeFile(path.join(root, 'opendil/frame.js'), 'runtime');
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const get = async (handler: ReturnType<typeof createProtocolHandler>, pathname: string) => {
        const response = await handler(new Request(`${APP_ORIGIN}${pathname}`));

        return { status: response.status, body: await response.text() };
    };
    const entry = (text: string) => ({ sha256: sha256(encoder.encode(text)), size: text.length });

    test("serves the app's own copy as it is, and an app route its index", async () => {
        const handler = createProtocolHandler(root);

        expect(await get(handler, '/assets/app.js')).toEqual({ status: 200, body: 'app' });
        expect(await get(handler, '/projects/1')).toEqual({ status: 200, body: 'page' });
        expect((await get(handler, '/missing.js')).status).toBe(404);
    });

    test("serves an installed bundle's file only while it matches the manifest", async () => {
        const handler = createProtocolHandler(root, {
            'index.html': entry('page'),
            'assets/app.js': entry('app'),
            'opendil/frame.html': entry('frame'),
        });

        expect(await get(handler, '/assets/app.js')).toEqual({ status: 200, body: 'app' });
        expect(await get(handler, '/projects/1')).toEqual({ status: 200, body: 'page' });
        expect(await get(handler, '/opendil/frame.html')).toEqual({ status: 200, body: 'frame' });

        await writeFile(path.join(root, 'assets/app.js'), 'altered');
        await writeFile(path.join(root, 'assets/extra.js'), 'extra');
        await writeFile(path.join(root, 'opendil/frame.html'), 'altered');

        expect((await get(handler, '/assets/app.js')).status).toBe(404);
        expect((await get(handler, '/assets/extra.js')).status).toBe(404);
        expect((await get(handler, '/opendil/frame.html')).status).toBe(404);
    });

    test('opens the OpenDIL frame in an opaque sandbox and limits its policy to the runtime files', async () => {
        await writeFile(path.join(root, 'opendil/other.html'), 'other');
        const handler = createProtocolHandler(root);
        const frame = await handler(new Request(`${APP_ORIGIN}/opendil/frame.html`));
        const script = await handler(new Request(`${APP_ORIGIN}/opendil/frame.js`));
        const other = await handler(new Request(`${APP_ORIGIN}/opendil/other.html`));

        expect(frame.headers.get('content-security-policy')).toBe("sandbox allow-scripts; frame-ancestors 'self'");
        expect(script.headers.get('content-security-policy')).toBeNull();
        expect(await script.text()).toBe('runtime');
        expect(other.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    });
});

test("the page an agent's mockup runs in is cut off from the app and the network", async () => {
    const response = await createProtocolHandler('/nowhere')(new Request(`${APP_ORIGIN}${PREVIEW_FRAME_PATH}`));
    const policy = response.headers.get('content-security-policy')!.split('; ');

    expect(response.status).toBe(200);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'self'");
    expect(policy.find(part => part.startsWith('sandbox'))).toBe('sandbox allow-scripts allow-forms');
    expect(policy.join()).not.toContain('http');
});

describe('CONTENT_SECURITY_POLICY', () => {
    const directive = (name: string) => CONTENT_SECURITY_POLICY.split('; ').find(part => part.startsWith(`${name} `));

    test("lets the page frame a blob (the file manager's PDF preview) and nothing from outside the app", () => {
        expect(directive('frame-src')).toBe("frame-src 'self' blob:");
        expect(directive('frame-ancestors')).toBe("frame-ancestors 'none'");
        expect(directive('object-src')).toBe("object-src 'none'");
        expect(directive('script-src')).toBe("script-src 'self' 'wasm-unsafe-eval'");
    });
});
