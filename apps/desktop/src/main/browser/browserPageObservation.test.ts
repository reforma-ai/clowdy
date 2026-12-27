import { BROWSER_ERROR } from '@clowdy/protocol';
import { expect, it, vi } from 'vitest';

import recorded from '../../../scripts/fixtures/browser-observation/recorded.json';
import { observeBrowserPage } from './browserPageObservation';
import { BrowserSnapshot } from './browserSnapshot';

it('reports user activity that happens while reading the page', async () => {
    let userAt = 0;
    let index = 0;
    const host = {
        send: async (method: string) => {
            const entry = recorded.initialRecording[index++];
            expect(method).toBe(entry.method);
            if (!('result' in entry)) throw new Error('Frame is in another process');
            userAt = 900;
            return entry.result;
        },
        getTitle: () => 'Fixture',
        getURL: () => 'https://example.test/',
        getUserAt: () => userAt,
    };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
        const result = await observeBrowserPage(new BrowserSnapshot(), host, { type: 'observe' }, () => {});
        expect(result.userActiveMs).toBe(100);
    } finally {
        clock.mockRestore();
    }
});

it('discards an in-flight observation after takeover and stops sending page commands', async () => {
    let active = true;
    let release!: (result: unknown) => void;
    const commands: string[] = [];
    const host = {
        send: (method: string) => {
            commands.push(method);
            return new Promise(resolve => {
                release = resolve;
            });
        },
        getTitle: () => 'Fixture',
        getURL: () => 'https://example.test/',
    };
    const pending = observeBrowserPage(new BrowserSnapshot(), host, { type: 'observe' }, () => {
        if (!active) throw new Error(BROWSER_ERROR.paused);
    });
    active = false;
    release({ cssVisualViewport: { clientWidth: 800, clientHeight: 600 } });
    await expect(pending).rejects.toThrow(BROWSER_ERROR.paused);
    expect(commands).toEqual(['Page.getLayoutMetrics']);
});

it('does not reach the host when its grant is unavailable', async () => {
    const commands: string[] = [];
    const host = {
        send: async (method: string) => {
            commands.push(method);
            return {};
        },
        getTitle: () => 'Fixture',
        getURL: () => 'https://example.test/',
    };
    await expect(
        observeBrowserPage(new BrowserSnapshot(), host, { type: 'observe' }, () => {
            throw new Error(BROWSER_ERROR.paused);
        })
    ).rejects.toThrow(BROWSER_ERROR.paused);
    expect(commands).toEqual([]);
});
