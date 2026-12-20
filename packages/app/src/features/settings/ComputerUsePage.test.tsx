// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ComputerUsePage } from './ComputerUsePage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Page = observer(ComputerUsePage);

let container: HTMLDivElement;
let root: Root;

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.desktop = undefined;
});

describe('ComputerUsePage', () => {
    it('shows protected apps subtitle, authenticators, and omits standalone Clowdy row', async () => {
        window.desktop = {
            platform: 'darwin',
            computerAccess: {
                settings: vi.fn(async () => ({ enabled: true, alwaysAllowed: [] })),
                update: vi.fn(async () => ({ enabled: true, alwaysAllowed: [] })),
                onChanged: vi.fn(() => () => {}),
            },
        } as never;

        act(() => root.render(<Page />));
        await settle();

        expect(container.textContent).toContain('Protected apps');
        expect(container.textContent).toContain('These apps can never be controlled by Clowdy');
        expect(container.textContent).toContain('Proton Pass');
        expect(container.textContent).toContain('Authenticators');
        expect(container.textContent).toContain('Proton Authenticator');
        expect(container.textContent).toContain('Google Authenticator');

        const section = [...container.querySelectorAll('section')].find(el =>
            el.textContent?.includes('Protected apps')
        );
        expect(section).toBeDefined();
        expect(section!.textContent).not.toContain('ClowdymacOS password');
        const titles = [...section!.querySelectorAll('h2, p, span, div')]
            .map(el => el.textContent?.trim())
            .filter(text => text === 'Clowdy');
        expect(titles).toEqual([]);
    });

    it('shows inline Accessibility and Screen Recording controls and helper issue on macOS', async () => {
        const open = vi.fn().mockResolvedValue(undefined);
        window.desktop = {
            platform: 'darwin',
            computerAccess: {
                settings: vi.fn(async () => ({ enabled: true, alwaysAllowed: [] })),
                update: vi.fn(async () => ({ enabled: true, alwaysAllowed: [] })),
                onChanged: vi.fn(() => () => {}),
            },
            systemAccess: {
                status: vi.fn(async () => ({
                    accessibility: 'unknown',
                    screen: 'allowed',
                    computerIssue: 'accessibility',
                })),
                open,
            },
        } as never;

        act(() => root.render(<Page />));
        await settle();

        expect(container.textContent).toContain('Most recent computer control issue');
        expect(container.textContent).toContain('The computer helper could not use Accessibility');
        expect(container.querySelector('[data-tone=danger]')?.textContent).toBe('Denied');
        expect(container.querySelector('[data-tone=success]')?.textContent).toBe('Allowed');

        const checkButton = container.querySelector<HTMLButtonElement>('button[aria-label="Open system settings"]')!;
        await act(async () => checkButton.click());
        expect(open).toHaveBeenCalledWith('accessibility');
    });
});
