// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
import { GitHubAppConnection } from './GitHubAppConnection';

import type { Transport } from '../../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

async function render(transport: Transport) {
    await act(async () => root.render(<GitHubAppConnection transport={transport} />));
}
async function press(label: string) {
    await act(async () => {
        const button = [...container.querySelectorAll('button')].find(item => item.textContent === label);
        expect(button, label).toBeDefined();
        button!.click();
    });
}

it('authorizes without gh, shows the device code and cancels without completing later', async () => {
    const base = new FixtureTransport({ gitWrites: { github: 'not_signed_in' }, gitHub: { signin: 'running' } });
    await render(base);
    await press('Connect GitHub App');
    expect(container.textContent).toContain('ABCD-1234');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://github.com/login/device');
    await press('Cancel authorization');
    expect(container.textContent).not.toContain('ABCD-1234');
    expect((await base.getGitHubAppStatus()).connected).toBe(false);
});

it('disconnects locally and offers separate GitHub revocation', async () => {
    const base = new FixtureTransport();
    await render(base);
    expect(container.textContent).toContain('GitHub App connected');
    expect(container.querySelector('a')?.getAttribute('href')).toContain('/clowdy-app/installations/new');
    await press('Disconnect GitHub App');
    expect((await base.getGitHubAppStatus()).connected).toBe(false);
    expect(container.textContent).toContain('Revoke on GitHub');
    expect(container.textContent).toContain('Connect GitHub App');
});

it('refreshes after returning from GitHub and reports a failed status read with retry', async () => {
    const base = new FixtureTransport();
    const read = vi.fn(() => base.getGitHubAppStatus());
    await render(overrideTransport(base, { getGitHubAppStatus: read }));
    read.mockRejectedValueOnce(new Error('GitHub is unavailable'));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(container.textContent).toContain('GitHub is unavailable');
    await press('Try again');
    expect(container.textContent).not.toContain('GitHub is unavailable');
    expect(read).toHaveBeenCalledTimes(3);
});
