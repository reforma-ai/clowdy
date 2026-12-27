// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { observedProjectIconDataUrl, rasterizeProjectIcon } from './projectIconPng';

const picture = 'data:image/png;base64,AAAA';
let image: { onload?: () => void; naturalWidth: number; naturalHeight: number };

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('Image', function FakeImage() {
        image = { naturalWidth: 10, naturalHeight: 10 };
        return image;
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: () => {} } as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(picture);
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

it('lets who waits go on after a while and still keeps a picture that arrives late', async () => {
    const waiting = rasterizeProjectIcon('blob:late');
    await vi.advanceTimersByTimeAsync(300);
    await expect(waiting).resolves.toBeUndefined();
    expect(observedProjectIconDataUrl('blob:late')).toBeUndefined();
    image.onload!();
    expect(observedProjectIconDataUrl('blob:late')).toBe(picture);
});
