import { MAX_BROWSER_IMAGE_CHARS } from '@clowdy/protocol';
import { nativeImage, screen } from 'electron';

import type { BrowserActionRequest, BrowserImage, BrowserResult } from '@clowdy/protocol';
import type { WebContents } from 'electron';
import type { BrowserAgentLease } from './browserAgentLease';

async function captureImages(
    lease: BrowserAgentLease,
    check: () => void,
    capture: (checkCapture: () => void) => Promise<BrowserImage>
): Promise<{ image: BrowserImage; uiImage?: BrowserImage }> {
    const generation = lease.contextGeneration;
    const checkCapture = () => {
        check();
        if (generation !== lease.contextGeneration) throw new Error('Page changed during capture');
    };
    if (!lease.cursor) {
        const image = await capture(checkCapture);
        checkCapture();
        return { image };
    }
    await lease.cursorNavigation;
    checkCapture();
    if (lease.cursorFault) throw new Error('Browser cursor is unavailable');
    let image: BrowserImage;
    try {
        await lease.cursor.setVisible(false);
        checkCapture();
        image = await capture(checkCapture);
        checkCapture();
    } finally {
        try {
            await lease.cursor.setVisible(true);
        } catch (error) {
            lease.cursorFault = true;
            // biome-ignore lint/correctness/noUnsafeFinally: A failed restoration must fail the capture.
            throw error;
        }
    }
    checkCapture();
    const uiImage = await capture(checkCapture);
    checkCapture();
    return { image, uiImage };
}
async function captureCompositorScreenshot(
    contents: WebContents,
    clip: Extract<BrowserActionRequest['action'], { type: 'screenshot' }>['clip'],
    checkCapture: () => void
): Promise<BrowserImage> {
    let params: Record<string, unknown> = {
        format: 'png',
        captureBeyondViewport: false,
    };
    if (clip) {
        const metrics = await contents.debugger.sendCommand('Page.getLayoutMetrics');
        checkCapture();
        const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
        const rawZoom =
            typeof viewport?.zoom === 'number' && Number.isFinite(viewport.zoom) && viewport.zoom > 0
                ? viewport.zoom
                : typeof contents.getZoomFactor === 'function'
                  ? contents.getZoomFactor()
                  : 1;
        const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
        const pageX = typeof viewport?.pageX === 'number' && Number.isFinite(viewport.pageX) ? viewport.pageX : 0;
        const pageY = typeof viewport?.pageY === 'number' && Number.isFinite(viewport.pageY) ? viewport.pageY : 0;
        params = {
            ...params,
            clip: {
                x: (clip.x + pageX) * zoom,
                y: (clip.y + pageY) * zoom,
                width: clip.width * zoom,
                height: clip.height * zoom,
                scale: 1,
            },
        };
    }
    let mimeType: BrowserImage['mimeType'] = 'image/png';
    let capture = await contents.debugger.sendCommand('Page.captureScreenshot', params);
    if (typeof capture.data === 'string' && capture.data.length > MAX_BROWSER_IMAGE_CHARS) {
        checkCapture();
        mimeType = 'image/jpeg';
        capture = await contents.debugger.sendCommand('Page.captureScreenshot', {
            ...params,
            format: 'jpeg',
            quality: 85,
        });
    }
    if (typeof capture.data !== 'string' || !capture.data || capture.data.length > MAX_BROWSER_IMAGE_CHARS)
        throw new Error('The page capture is too large or invalid');
    const image = nativeImage.createFromBuffer(Buffer.from(capture.data, 'base64'));
    if (image.isEmpty()) throw new Error('The page capture is too large or invalid');
    return { mimeType, data: capture.data };
}

export async function captureBrowserScreenshot(
    lease: BrowserAgentLease,
    action: Extract<BrowserActionRequest['action'], { type: 'screenshot' }>,
    check: () => void,
    navigationThumbnail = false
): Promise<BrowserResult> {
    const contents = lease.contents;
    if (action.fullPage) {
        if (action.clip) throw new Error('A full-page screenshot cannot also have a clip');
        const metrics = await contents.debugger.sendCommand('Page.getLayoutMetrics');
        check();
        const size = metrics.cssContentSize;
        if (
            !size ||
            !Number.isFinite(size.width) ||
            !Number.isFinite(size.height) ||
            size.width < 1 ||
            size.height < 1 ||
            size.width > 16_384 ||
            size.height > 16_384 ||
            size.width * size.height > 16_000_000
        )
            throw new Error('The page is too large to capture');
        const scales = screen.getAllDisplays().map(display => display.scaleFactor);
        if (!scales.length || scales.some(scale => !Number.isFinite(scale) || scale <= 0))
            throw new Error('The display scale is unavailable');
        const scale = 1 / Math.max(1, ...scales);
        const images = await captureImages(lease, check, async () => {
            const captured = await contents.debugger.sendCommand('Page.captureScreenshot', {
                format: 'jpeg',
                quality: 80,
                captureBeyondViewport: true,
                clip: {
                    x: 0,
                    y: 0,
                    width: Math.ceil(size.width),
                    height: Math.ceil(size.height),
                    scale,
                },
            });
            if (
                typeof captured.data !== 'string' ||
                !captured.data ||
                captured.data.length > MAX_BROWSER_IMAGE_CHARS ||
                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(captured.data)
            )
                throw new Error('The page capture is too large or invalid');
            const bytes = Buffer.from(captured.data, 'base64');
            if (
                bytes.toString('base64') !== captured.data ||
                bytes.length < 4 ||
                bytes[0] !== 0xff ||
                bytes[1] !== 0xd8 ||
                bytes[bytes.length - 2] !== 0xff ||
                bytes[bytes.length - 1] !== 0xd9 ||
                nativeImage.createFromBuffer(bytes).isEmpty()
            )
                throw new Error('The page capture is too large or invalid');
            return { mimeType: 'image/jpeg', data: captured.data };
        });
        check();
        return {
            url: contents.getURL(),
            title: contents.getTitle(),
            generation: lease.snapshot.generation,
            ...images,
            ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
        };
    }
    const images = await captureImages(lease, check, async checkCapture => {
        // The view may have moved into the preview while its cursor was being hidden.
        const scale = lease.view.agentInputScale?.(lease.tab) ?? 1;
        // Electron's capturePage() captures scaled-down emulated or preview views at the view's shrunk
        // resolution or paints the scaled page into the top-left corner of a blank full-size frame.
        if (scale !== 1) return captureCompositorScreenshot(contents, action.clip, checkCapture);
        const rawZoom = typeof contents.getZoomFactor === 'function' ? contents.getZoomFactor() : 1;
        const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
        const clip =
            action.clip && zoom !== 1
                ? {
                      x: Math.round(action.clip.x * zoom),
                      y: Math.round(action.clip.y * zoom),
                      width: Math.max(1, Math.round(action.clip.width * zoom)),
                      height: Math.max(1, Math.round(action.clip.height * zoom)),
                  }
                : action.clip;
        try {
            const capture = await contents.capturePage(clip);
            return { mimeType: 'image/png', data: capture.toPNG().toString('base64') };
        } catch (error) {
            // Only the daemon's automatic navigation card may recover this first-surface failure.
            if (!navigationThumbnail || clip || !(error instanceof Error) || error.message !== 'UnknownVizError')
                throw error;
            checkCapture();
        }
        // A compositor frame can recover a native surface that is not ready yet.
        // This does not establish readiness for asynchronous application content.
        return captureCompositorScreenshot(contents, undefined, checkCapture);
    });
    check();
    return {
        url: contents.getURL(),
        title: contents.getTitle(),
        generation: lease.snapshot.generation,
        ...images,
        ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
    };
}
