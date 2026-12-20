// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { openEffects } from '../openWith';
import { GitHubAccessActions, gitHubAccessDetails } from './GitHubAccessActions';

vi.mock('../openWith', () => ({ openEffects: { openUrl: vi.fn() } }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});
it('offers an explicit grant for the failed repository without repeating the operation', async () => {
    await act(async () =>
        root.render(
            <GitHubAccessActions
                details={{
                    github: 'grant_required',
                    owner: 'acme',
                    name: 'second',
                    installUrl: 'https://github.com/apps/clowdy-app/installations/new',
                }}
            />
        )
    );
    expect(container.textContent).toContain('acme/second');
    await act(async () => container.querySelector('button')!.click());
    expect(openEffects.openUrl).toHaveBeenCalledWith('https://github.com/apps/clowdy-app/installations/new');
});
it('keeps unrelated Git failures free of GitHub recovery', async () => {
    expect(gitHubAccessDetails({ reason: 'conflict' })).toBeUndefined();
    await act(async () => root.render(<GitHubAccessActions details={{ reason: 'conflict' }} />));
    expect(container.textContent).toBe('');
});
it('explains unavailable access without suggesting a grant can fix the outage', async () => {
    await act(async () =>
        root.render(
            <GitHubAccessActions
                details={{ github: 'unavailable', installUrl: 'https://github.com/apps/clowdy-app/installations/new' }}
            />
        )
    );
    expect(container.textContent).toContain('could not verify access');
    expect(container.querySelector('button')).toBeNull();
});
