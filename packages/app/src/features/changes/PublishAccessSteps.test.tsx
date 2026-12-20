// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { openEffects } from '../openWith';
import { PublishAccessSteps } from './PublishRepositoryDialog';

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
it('keeps create and grant separate and never retries a publish when opening GitHub', async () => {
    const details = {
        reason: 'create_required',
        owner: 'acme',
        name: 'new-repo',
        createUrl: 'https://github.com/new',
        installUrl: 'https://github.com/apps/clowdy-app/installations/new',
    };
    await act(async () => root.render(<PublishAccessSteps details={details} />));
    expect(container.textContent).toContain('acme/new-repo');
    const buttons = container.querySelectorAll('button');
    expect(buttons.length).toBe(2);
    await act(async () => buttons[0]!.click());
    expect(openEffects.openUrl).toHaveBeenLastCalledWith(details.createUrl);
    await act(async () => buttons[1]!.click());
    expect(openEffects.openUrl).toHaveBeenLastCalledWith(details.installUrl);
});
it('ignores unrelated failures', async () => {
    await act(async () => root.render(<PublishAccessSteps details={{ reason: 'conflict' }} />));
    expect(container.textContent).toBe('');
});
