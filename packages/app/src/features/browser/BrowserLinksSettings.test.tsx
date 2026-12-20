// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { BrowserLinksSettings } from './BrowserLinksSettings';
import { browserPreference } from './browserPreference';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    browserPreference.setWeb('system');
    browserPreference.setLocal('clowdy');
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
});

const select = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const press = (target: Element) =>
    act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
const choose = async (label: string, option: string) => {
    await press(select(label));
    await press(
        [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.includes(option))!
    );
};

it('shows where web links and local development links open now', async () => {
    await act(async () => root.render(<BrowserLinksSettings />));

    expect(select('Web links').textContent).toContain('System browser');
    expect(select('Local development links').textContent).toContain('Clowdy browser');
});

it('keeps each choice apart and remembers it', async () => {
    await act(async () => root.render(<BrowserLinksSettings />));

    await choose('Web links', 'Clowdy browser');
    expect(browserPreference.destinations).toEqual({ web: 'clowdy', local: 'clowdy' });

    await choose('Local development links', 'System browser');
    expect(browserPreference.destinations).toEqual({ web: 'clowdy', local: 'system' });
    expect(JSON.parse(localStorage.getItem('clowdy:browser:link-destinations')!)).toEqual({
        web: 'clowdy',
        local: 'system',
    });
});
