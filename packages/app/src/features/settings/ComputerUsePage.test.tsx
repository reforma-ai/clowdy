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

        act(() => root.render(<Page openSystemAccess={vi.fn()} />));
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
});
