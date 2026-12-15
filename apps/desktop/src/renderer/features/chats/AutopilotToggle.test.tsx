// @vitest-environment happy-dom
import { getLocale, setLocale } from '@clowdy/i18n';
import { type AutopilotPolicy, defaultAutopilotPolicy } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { type AutopilotGitContext } from './AutopilotPopover';
import { AutopilotToggle } from './AutopilotToggle';

import type { Transport } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-label="Autopilot"]')!;
const configure = () => container.querySelector<HTMLButtonElement>('button[aria-label="Configure Autopilot"]')!;

const draw = (
    policy: AutopilotPolicy,
    onChange = vi.fn(),
    options: {
        isDisabled?: boolean;
        appliesLater?: boolean;
        gitContext?: AutopilotGitContext;
        onConfigureRole?: (role: 'review' | 'design') => void;
    } = {}
) =>
    act(async () =>
        root.render(
            <AutopilotToggle
                policy={policy}
                onChange={onChange}
                isDisabled={options.isDisabled}
                appliesLater={options.appliesLater}
                gitContext={options.gitContext}
                onConfigureRole={options.onConfigureRole}
            />
        )
    );

function clickMenuItem(label: string) {
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const match = items.find(item => item.textContent?.includes(label));
    if (!match) {
        throw new Error(`Menu item "${label}" not found among: ${items.map(i => i.textContent).join(' | ')}`);
    }
    return act(async () => {
        match.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        match.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        match.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        match.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        match.click();
    });
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = '';
});

describe('AutopilotToggle', () => {
    it.each([
        ['en', 'Autopilot'],
        ['es', 'Autopilot'],
        ['ru', 'Автопилот'],
    ] as const)('shows the accessible feature name and Off, Safe, Full statuses in %s', async (locale, name) => {
        const previous = getLocale();
        try {
            setLocale(locale);
            await draw(defaultAutopilotPolicy('safe'));
            const main = () => container.querySelector(`button[aria-label="${name}"]`);
            expect(main()?.textContent).toBe('');
            expect(main()?.querySelectorAll('svg')).toHaveLength(1);
            expect(container.textContent).toContain('Safe');

            await draw(defaultAutopilotPolicy('full'));
            expect(container.textContent).toContain('Full');

            await draw(defaultAutopilotPolicy('off'));
            expect(container.textContent).toContain('Off');
        } finally {
            act(() => setLocale(previous));
        }
    });

    it('is pressed in Safe and Full and unpressed in Off', async () => {
        await draw(defaultAutopilotPolicy('safe'));
        expect(toggle().getAttribute('aria-pressed')).toBe('true');

        await draw(defaultAutopilotPolicy('full'));
        expect(toggle().getAttribute('aria-pressed')).toBe('true');

        await draw(defaultAutopilotPolicy('off'));
        expect(toggle().getAttribute('aria-pressed')).toBe('false');
    });

    it('toggles Off <-> last active policy while preserving customized options', async () => {
        const onChange = vi.fn();
        const customized: AutopilotPolicy = {
            ...defaultAutopilotPolicy('safe'),
            review: { code: true, visual: true },
            delivery: {
                mode: 'merge-checkout',
                triage: { enabled: false, comments: 'bots', autoReply: false, mergeWhenReady: false },
            },
        };

        await draw(customized, onChange);
        await act(async () => toggle().click());
        const off = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        expect(off).toMatchObject({
            level: 'off',
            lastActiveLevel: 'safe',
            review: { code: true, visual: true },
            delivery: { mode: 'merge-checkout' },
        });

        await draw(off, onChange);
        await act(async () => toggle().click());
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'safe',
                review: { code: true, visual: true },
                delivery: { mode: 'merge-checkout', triage: off.delivery.triage },
            })
        );
    });

    it('stays disabled when mode cannot change', async () => {
        const onChange = vi.fn();
        await draw(defaultAutopilotPolicy('safe'), onChange, { isDisabled: true });

        expect(toggle().disabled).toBe(true);
        expect(configure().disabled).toBe(true);
    });

    it('opens select rows, auto-activates from Off, adapts Delivery to git context, and configures roles', async () => {
        const onChange = vi.fn();
        const onConfigureRole = vi.fn();

        await draw(defaultAutopilotPolicy('off'), onChange, {
            gitContext: { isRepository: true, hasRemote: true, isWorktree: true, targetBranch: 'feat/v2' },
            onConfigureRole,
        });

        await act(async () => configure().click());
        const popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover).not.toBeNull();
        expect(popover.textContent).toContain('No review');
        expect(popover.textContent).toContain('Keep here');

        await clickMenuItem('No review');
        await clickMenuItem('Visual review');
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'safe',
                review: { code: false, visual: true },
            })
        );

        await clickMenuItem('Configure review role');
        expect(onConfigureRole).toHaveBeenCalledWith('review');

        await act(async () => configure().click());
        await clickMenuItem('Keep here');
        const menus = [...document.body.querySelectorAll('[role="menu"]')];
        const deliveryMenu = menus.at(-1)!;
        expect(deliveryMenu.closest('[aria-hidden="true"]')).toBeNull();
        expect(deliveryMenu.textContent).toContain('Merge into feat/v2');
        expect(deliveryMenu.textContent).toContain('Open PR');
        expect(deliveryMenu.textContent).toContain('Open and auto-merge PR');
        expect(deliveryMenu.textContent).not.toContain('Push');

        // Pressing Escape closes only the submenu while keeping the outer Autopilot popover open.
        await act(async () => {
            deliveryMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    });

    it('hides Delivery without a repository and reveals PR triage select under Open PR', async () => {
        const onChange = vi.fn();

        await draw(defaultAutopilotPolicy('safe'), onChange, {
            gitContext: { isRepository: false, hasRemote: false, isWorktree: false },
        });
        await act(async () => configure().click());
        let popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.textContent).toContain('Review code');
        expect(popover.textContent).not.toContain('Keep here');
        await act(async () => configure().click());

        await draw(defaultAutopilotPolicy('full'), onChange, {
            gitContext: { isRepository: true, hasRemote: true, isWorktree: false },
        });
        await act(async () => configure().click());
        popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.textContent).toContain('Open and auto-merge PR');
        expect(popover.textContent).toContain('Triage and reply to all comments');

        await clickMenuItem('Open and auto-merge PR');
        const deliveryMenu = [...document.body.querySelectorAll('[role="menu"]')].at(-1)!;
        expect(deliveryMenu.textContent).not.toContain('Merge into');

        await clickMenuItem('Triage and reply to all comments');
        const triageMenu = [...document.body.querySelectorAll('[role="menu"]')].at(-1)!;
        expect(triageMenu.textContent).toContain('No PR triage');
        expect(triageMenu.textContent).toContain('Bots only');
        expect(triageMenu.textContent).toContain('All comments');
        expect(triageMenu.textContent).toContain('Auto-reply');
    });

    it('restores lastActiveLevel Full on option toggle from Off, hides remote Delivery without a remote, and updates via slider', async () => {
        const onChange = vi.fn();

        await draw(
            {
                ...defaultAutopilotPolicy('off'),
                lastActiveLevel: 'full',
            },
            onChange,
            {
                gitContext: { isRepository: true, hasRemote: false, isWorktree: true, targetBranch: 'main' },
            }
        );

        await act(async () => configure().click());
        const popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.textContent).toContain('Keep here');
        expect(popover.textContent).not.toContain('Open PR');

        await clickMenuItem('Keep here');
        const deliveryMenu = [...document.body.querySelectorAll('[role="menu"]')].at(-1)!;
        expect(deliveryMenu.textContent).toContain('Merge into main');
        expect(deliveryMenu.textContent).not.toContain('Push');
        expect(deliveryMenu.textContent).not.toContain('Open PR');

        await clickMenuItem('No review');
        await clickMenuItem('Code review');
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'full',
                review: { code: true, visual: false },
            })
        );

        const slider = popover.querySelector<HTMLElement>('[role="slider"]')!;
        await act(async () => {
            slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        });
        expect(onChange).toHaveBeenLastCalledWith(defaultAutopilotPolicy('full'));

        const safeStop = [...popover.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent === 'Safe'
        )!;
        await act(async () => safeStop.click());
        expect(onChange).toHaveBeenLastCalledWith(defaultAutopilotPolicy('safe'));
    });

    it('reads git context lazily only when the configuration popover opens', async () => {
        const getGitStatus = vi.fn(async () => ({
            isRepository: true as const,
            origin: false,
            head: { kind: 'branch' as const, name: 'next' },
            dirty: false,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
        }));
        const transport = { getGitStatus } as unknown as Transport;

        await act(async () =>
            root.render(
                <PlaceTransportProvider value={transport}>
                    <AutopilotToggle
                        policy={defaultAutopilotPolicy('safe')}
                        projectId="p-1"
                        place={{ folder: { id: 'f-1', path: '/work/repo' } }}
                        isWorktree
                        onChange={vi.fn()}
                    />
                </PlaceTransportProvider>
            )
        );

        expect(getGitStatus).not.toHaveBeenCalled();

        await act(async () => configure().click());
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });

        expect(getGitStatus).toHaveBeenCalledTimes(1);
        await clickMenuItem('Keep here');
        const deliveryMenu = [...document.body.querySelectorAll('[role="menu"]')].at(-1)!;
        expect(deliveryMenu.textContent).toContain('Merge into next');
        expect(deliveryMenu.textContent).not.toContain('Push');
    });

    it('explains what Autopilot does on keyboard focus and when a change applies on the next message', async () => {
        const reach = () =>
            act(async () => {
                toggle().blur();
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
                toggle().focus();
            });
        const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent;

        await draw(defaultAutopilotPolicy('off'));
        await reach();
        expect(tooltip()).toContain('Autopilot mode decides on its own and orchestrates tasks and agents');
        expect(tooltip()).toContain('stops only when it needs something from you');
        expect(tooltip()).not.toContain('next message');

        await draw(defaultAutopilotPolicy('off'), vi.fn(), { appliesLater: true });
        await reach();
        expect(tooltip()).toContain('A change applies from the next message');
    });
});
