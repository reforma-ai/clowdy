import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createWorkPlace } from './workPlace';

let dir: string;
let paused: boolean;
const reloadWindows = vi.fn();
const setPaused = vi.fn((next: boolean) => {
    paused = next;
});
const create = () =>
    createWorkPlace({ file: path.join(dir, 'local-work-off'), isPaused: () => paused, setPaused, reloadWindows });

beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'clowdy-work-place-'));
    paused = false;
    vi.clearAllMocks();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('keeps each choice for the next start, and reloads the windows only when this computer goes or comes back', () => {
    const steps = [
        ['local', 0],
        ['remote', 1],
        ['remote', 1],
        ['local', 2],
        ['remote', 3],
        ['all', 4],
    ] as const;
    expect(create().read()).toBe('all');
    for (const [place, reloads] of steps) {
        create().set(place);
        expect(create().read()).toBe(place);
        expect(paused).toBe(place === 'local');
        expect(reloadWindows).toHaveBeenCalledTimes(reloads);
    }
});

it('changes nothing when the other devices cannot be paused now', () => {
    create().set('remote');
    setPaused.mockImplementationOnce(() => {
        throw new Error('A device is being set up');
    });
    expect(() => create().set('local')).toThrow('A device is being set up');
    expect(create().read()).toBe('remote');
    expect(reloadWindows).toHaveBeenCalledTimes(1);
});
