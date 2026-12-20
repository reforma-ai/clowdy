// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'clowdy:always-show-chat-info';

async function load() {
    vi.resetModules();
    return (await import('./alwaysShowInfo')).alwaysShowInfo;
}

beforeEach(() => localStorage.clear());

describe('always show chat info', () => {
    it('is on by default', async () => {
        expect((await load()).enabled).toBe(true);
    });

    it('keeps an explicit choice to turn it off', async () => {
        (await load()).setEnabled(false);
        expect((await load()).enabled).toBe(false);
    });
});
