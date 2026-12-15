// @vitest-environment happy-dom
import { getLocale, setLocale } from '@clowdy/i18n';
import { type AutopilotPolicy, defaultAutopilotPolicy } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { type AutopilotGitContext } from './AutopilotPopover';
import { AutopilotToggle } from './AutopilotToggle';
import { writeAutopilotProfile } from './chatModeMemory';

import type { Transport } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const pill = () => container.querySelector<HTMLButtonElement>('button[aria-label="Autopilot"]')!;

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
    const items = [
        ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"], [role="option"]'),
    ];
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

function cmdClick(target: HTMLElement) {
    return act(async () => {
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
    });
}

beforeEach(() => {
    localStorage.clear();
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
        ['en', 'Autopilot', 'Review', 'Grill'],
        ['es', 'Autopilot', 'Revisión', 'Grill'],
        ['ru', 'Автопилот', 'Ревью', 'Grill'],
    ] as const)(
        'renders a single select pill summarizing active Autopilot features in %s',
        async (locale, name, reviewLabel, defaultOffLabel) => {
            const previous = getLocale();
            try {
                setLocale(locale);
                await draw(defaultAutopilotPolicy('safe'));
                const main = () => container.querySelector(`button[aria-label="${name}"]`);
                expect(container.querySelectorAll('button')).toHaveLength(1);
                expect(main()?.textContent).toBe('Safe');
                expect(main()?.querySelectorAll('svg')).toHaveLength(2);

                await draw({ ...defaultAutopilotPolicy('safe'), grill: true });
                expect(main()?.textContent).toBe('Safe');

                await draw(defaultAutopilotPolicy('full'));
                expect(main()?.textContent).toBe('Full');

                await draw({ ...defaultAutopilotPolicy('full'), grill: true });
                expect(main()?.textContent).toBe('Full');

                await draw(defaultAutopilotPolicy('off'));
                expect(main()?.textContent).toBe(defaultOffLabel);

                await draw({
                    ...defaultAutopilotPolicy('off'),
                    grill: false,
                    review: { code: true, visual: false },
                });
                expect(main()?.textContent).toBe(reviewLabel);

                await draw({ ...defaultAutopilotPolicy('off'), grill: false });
                expect(main()?.textContent).toBe('Off');
            } finally {
                act(() => setLocale(previous));
            }
        }
    );

    it('quick-toggles Off <-> last active policy on Cmd+Click without opening the popover', async () => {
        const onChange = vi.fn();
        const fullTweaked: AutopilotPolicy = {
            ...defaultAutopilotPolicy('full'),
            review: { code: true, visual: false },
            delivery: {
                mode: 'merge-checkout',
                triage: { enabled: false, comments: 'bots', autoReply: false, mergeWhenReady: false },
            },
        };

        await draw(fullTweaked, onChange);
        await cmdClick(pill());
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        const off = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        expect(off).toMatchObject({
            level: 'off',
            lastActiveLevel: 'full',
            review: { code: false, visual: false },
            delivery: { mode: 'keep' },
        });

        await draw(off, onChange);
        await cmdClick(pill());
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'full',
                grill: false,
                review: { code: true, visual: false },
                delivery: expect.objectContaining({ mode: 'merge-checkout' }),
            })
        );

        // With per-level profiles saved, Cmd+Click Off <-> Full restores each mode's own choices.
        const fullWithGrill: AutopilotPolicy = { ...fullTweaked, grill: true };
        writeAutopilotProfile('full', {
            grill: true,
            review: { code: true, visual: false },
            delivery: fullWithGrill.delivery,
        });
        writeAutopilotProfile('off', {
            grill: false,
            review: { code: false, visual: false },
            delivery: defaultAutopilotPolicy('off').delivery,
        });
        await draw(fullWithGrill, onChange);
        await cmdClick(pill());
        const savedOff = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        expect(savedOff).toMatchObject({
            level: 'off',
            lastActiveLevel: 'full',
            grill: false,
            review: { code: false, visual: false },
            delivery: { mode: 'keep' },
        });
        await draw(savedOff, onChange);
        await cmdClick(pill());
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'full',
                grill: true,
                review: { code: true, visual: false },
                delivery: expect.objectContaining({ mode: 'merge-checkout' }),
            })
        );
    });

    it('stays disabled when mode cannot change', async () => {
        const onChange = vi.fn();
        await draw(defaultAutopilotPolicy('safe'), onChange, { isDisabled: true });

        expect(pill().disabled).toBe(true);
    });

    it('closes cleanly on outside click and on repeat pointer+click of the trigger without reopening', async () => {
        await draw(defaultAutopilotPolicy('safe'));
        const outside = document.createElement('div');
        document.body.append(outside);

        await act(async () => pill().click());
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

        // Simulate realistic pointerdown + click outside into the chat.
        await act(async () => {
            outside.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
            outside.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            outside.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
            outside.click();
        });
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();

        // Re-open, then simulate realistic pointerdown + click on the trigger button: closes and stays closed.
        await act(async () => pill().click());
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
        await act(async () => {
            pill().dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            pill().dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
            pill().dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            pill().dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
            pill().click();
        });
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });

    function clickCheckbox(label: string) {
        const input = document.body.querySelector<HTMLInputElement>(`input[type="checkbox"][aria-label="${label}"]`);
        if (!input) {
            throw new Error(`Checkbox "${label}" not found`);
        }
        return act(async () => {
            input.click();
        });
    }

    function clickButton(label: string) {
        const button =
            document.body.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ??
            document.body.querySelector<HTMLButtonElement>(`button[aria-labelledby]`);
        if (!button) {
            throw new Error(`Button "${label}" not found`);
        }
        return act(async () => {
            button.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            button.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            button.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            button.click();
        });
    }

    it('renders flat Grill + Review rows, configures roles, adapts Deliver to git context, and toggles Grill on slider moves', async () => {
        const onChange = vi.fn();
        const onConfigureRole = vi.fn();

        await draw(defaultAutopilotPolicy('off'), onChange, {
            appliesLater: true,
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'feat/v2',
                baseBranch: 'main',
            },
            onConfigureRole,
        });

        await act(async () => pill().click());
        const popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover).not.toBeNull();
        expect(popover.textContent).not.toContain('applies from the next message');
        expect(popover.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Grill"]')?.checked).toBe(
            true
        );
        expect(popover.textContent).toContain('Review code');
        expect(popover.textContent).toContain('Review visual');
        expect(popover.textContent).toContain('Current branch');

        await clickCheckbox('Review visual');
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'off',
                review: { code: false, visual: true },
            })
        );

        const configureCode = popover.querySelector<HTMLButtonElement>('button[aria-label="Configure: Review code"]');
        const configureVisual = popover.querySelector<HTMLButtonElement>(
            'button[aria-label="Configure: Review visual"]'
        );
        expect(configureCode).not.toBeNull();
        expect(configureVisual).not.toBeNull();
        await act(async () => configureCode!.click());
        expect(onConfigureRole).toHaveBeenCalledWith('review');

        await act(async () => pill().click());
        await clickButton('Deliver');
        const listboxes = [...document.body.querySelectorAll('[role="listbox"]')];
        const deliveryList = listboxes.at(-1)!;
        expect(deliveryList.closest('[aria-hidden="true"]')).toBeNull();
        expect(deliveryList.textContent).toContain('Main worktree (feat/v2)');
        expect(deliveryList.textContent).toContain('Commit changes locally on this branch');
        expect(deliveryList.textContent).toContain('Commit and merge into the feat/v2 worktree');
        expect(deliveryList.textContent).toContain('Pull Request to main');
        expect(deliveryList.textContent).toContain('Push branch and open a PR, switches to Safe');
        expect(deliveryList.textContent).toContain('Pull Request & Merge');
        expect(deliveryList.textContent).toContain('Open PR and merge when ready, switches to Full');
        expect(deliveryList.textContent).not.toContain('Push branch and open a pull request');

        // Pressing Escape closes only the submenu while keeping the outer Autopilot popover open.
        await act(async () => {
            deliveryList.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    });

    it('hides Deliver without a repository, allows multi-select Triage switches, and keeps current level when changing options', async () => {
        const onChange = vi.fn();

        await draw(defaultAutopilotPolicy('safe'), onChange, {
            gitContext: { isRepository: false, hasRemote: false, isWorktree: false },
        });
        await act(async () => pill().click());
        let popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.textContent).toContain('Review code');
        expect(popover.textContent).not.toContain('Current branch');
        await act(async () => pill().click());

        await draw(
            {
                ...defaultAutopilotPolicy('safe'),
                delivery: {
                    mode: 'pr',
                    triage: {
                        enabled: true,
                        conflicts: true,
                        ci: true,
                        bots: true,
                        humans: false,
                        autoReply: false,
                        mergeWhenReady: false,
                    },
                },
            },
            onChange,
            {
                gitContext: { isRepository: true, hasRemote: true, isWorktree: false, baseBranch: 'main' },
            }
        );
        await act(async () => pill().click());
        popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.textContent).toContain('Pull Request to main');
        expect(popover.textContent).toContain('Conflicts, CI, Bots');

        // Multi-select Triage menu keeps open while toggling switches without nested switch inputs or row selection shading.
        await clickButton('Triage');
        const triageMenu = [...document.body.querySelectorAll('[role="menu"]')].at(-1)!;
        expect(triageMenu.getAttribute('data-selection-appearance')).toBe('control');
        expect(triageMenu.textContent).toContain('Resolve conflicts');
        expect(triageMenu.textContent).toContain('Solve CI issues');
        expect(triageMenu.textContent).toContain('Resolve bot comments');
        expect(triageMenu.textContent).toContain('Resolve human comments');
        expect(triageMenu.textContent).toContain('Auto-reply to comments');
        expect(triageMenu.querySelectorAll('[role="menuitemcheckbox"][aria-checked="true"]')).toHaveLength(3);
        const indicators = [...triageMenu.querySelectorAll('[data-switch-indicator]')];
        expect(indicators).toHaveLength(5);
        expect(indicators.every(node => node.getAttribute('aria-hidden') === 'true')).toBe(true);
        expect(triageMenu.querySelectorAll('[role="switch"], input')).toHaveLength(0);
        expect(triageMenu.querySelectorAll('[data-switch-indicator][data-selected="true"]')).toHaveLength(3);

        // Clicking directly on the SwitchIndicator bubbles to toggle its parent MenuItem row.
        const humansIndicator = [...triageMenu.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')]
            .find(item => item.textContent?.includes('Resolve human comments'))
            ?.querySelector<HTMLElement>('[data-switch-indicator]');
        expect(humansIndicator).not.toBeNull();
        await act(async () => {
            humansIndicator!.click();
        });
        expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'safe',
                delivery: expect.objectContaining({
                    triage: expect.objectContaining({ humans: true, autoReply: false }),
                }),
            })
        );

        await draw(onChange.mock.calls.at(-1)![0] as AutopilotPolicy, onChange, {
            gitContext: { isRepository: true, hasRemote: true, isWorktree: false },
        });
        expect(triageMenu.querySelectorAll('[role="menuitemcheckbox"][aria-checked="true"]')).toHaveLength(4);
        expect(triageMenu.querySelectorAll('[data-switch-indicator][data-selected="true"]')).toHaveLength(4);

        await draw(
            {
                ...defaultAutopilotPolicy('safe'),
                delivery: {
                    mode: 'pr',
                    triage: {
                        enabled: false,
                        conflicts: false,
                        ci: false,
                        bots: false,
                        humans: false,
                        autoReply: true,
                        mergeWhenReady: false,
                    },
                },
            },
            onChange,
            {
                gitContext: { isRepository: true, hasRemote: true, isWorktree: false },
            }
        );
        expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="Triage"]')?.textContent).toBe('Off');

        await draw(onChange.mock.calls.at(-1)![0] as AutopilotPolicy, onChange, {
            gitContext: { isRepository: true, hasRemote: true, isWorktree: false },
        });
        await clickMenuItem('Auto-reply to comments');
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'full',
                lastActiveLevel: 'full',
                delivery: expect.objectContaining({
                    triage: expect.objectContaining({ humans: true, autoReply: true }),
                }),
            })
        );

        await act(async () => {
            triageMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        await clickButton('Deliver');
        const deliveryList = [...document.body.querySelectorAll('[role="listbox"]')].at(-1)!;
        expect(deliveryList.textContent).not.toContain('Main worktree');
        await clickMenuItem('Pull Request & Merge');
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'full',
                delivery: expect.objectContaining({
                    mode: 'pr',
                    triage: expect.objectContaining({ mergeWhenReady: true }),
                }),
            })
        );

        await draw(defaultAutopilotPolicy('full'), onChange, {
            gitContext: { isRepository: true, hasRemote: true, isWorktree: false },
        });
        expect(document.body.querySelector<HTMLButtonElement>('button[aria-label="Triage"]')?.textContent).toBe(
            'All, auto-reply'
        );
    });

    it('remembers choices across Off/Safe/Full, filters by mode ceiling, auto-promotes on PR choices, and shows tooltips on stop hover and drag', async () => {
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

        await act(async () => pill().click());
        const popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.textContent).toContain('Current branch');
        expect(popover.textContent).not.toContain('Pull Request to');
        expect(popover.textContent).not.toContain('Custom');
        // Descriptions live in tooltips on hover/drag, not as permanent text under the slider.
        expect(popover.textContent).not.toContain('Asks before sensitive actions');

        await clickButton('Deliver');
        const deliveryList = [...document.body.querySelectorAll('[role="listbox"]')].at(-1)!;
        expect(deliveryList.textContent).toContain('Main worktree (main)');
        expect(deliveryList.textContent).not.toContain('Push');
        expect(deliveryList.textContent).not.toContain('Pull Request to');
        await clickMenuItem('Main worktree (main)');
        const offMerged = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        expect(offMerged).toMatchObject({
            level: 'off',
            grill: true,
            delivery: expect.objectContaining({ mode: 'merge-checkout' }),
        });

        await draw(offMerged, onChange, {
            gitContext: { isRepository: true, hasRemote: false, isWorktree: true, targetBranch: 'main' },
        });
        await clickCheckbox('Review code');
        const offWithCodeReview = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        await draw(offWithCodeReview, onChange, {
            gitContext: { isRepository: true, hasRemote: false, isWorktree: true, targetBranch: 'main' },
        });
        expect(offWithCodeReview).toMatchObject({
            level: 'off',
            review: { code: true, visual: false },
            delivery: { mode: 'merge-checkout' },
        });

        // Moving to Safe loads Safe's independent profile without inheriting Off's Grill/Review/Delivery edits.
        const safeStop = popover.querySelector<HTMLButtonElement>('button[data-stop="safe"]')!;
        await act(async () => safeStop.click());
        const safeDefault = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        expect(safeDefault).toMatchObject({
            level: 'safe',
            lastActiveLevel: 'safe',
            grill: false,
            review: { code: true, visual: false },
            delivery: { mode: 'keep', triage: { enabled: false, mergeWhenReady: false, autoReply: false } },
        });

        await draw(safeDefault, onChange, {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'main',
                baseBranch: 'main',
            },
        });
        await clickButton('Deliver');
        await clickMenuItem('Pull Request to main');
        const safeWithPr = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        expect(safeWithPr).toMatchObject({
            level: 'safe',
            delivery: { mode: 'pr', triage: { mergeWhenReady: false, autoReply: false } },
        });

        await draw(safeWithPr, onChange, {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'main',
                baseBranch: 'main',
            },
        });
        await clickCheckbox('Review visual');
        const safeCustomized: AutopilotPolicy = {
            ...safeWithPr,
            review: { code: true, visual: true },
        };
        await draw(safeCustomized, onChange, {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'main',
                baseBranch: 'main',
            },
        });
        await clickButton('Deliver');
        await clickMenuItem('Pull Request & Merge');
        const fullPromoted = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        expect(fullPromoted).toMatchObject({
            level: 'full',
            grill: false,
            review: { code: true, visual: true },
            delivery: expect.objectContaining({
                mode: 'pr',
                triage: expect.objectContaining({ mergeWhenReady: true }),
            }),
        });

        // Sliding Full -> Off restores Off's own profile (Grill on, Code review on, Main worktree).
        await draw(fullPromoted, onChange, {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'main',
                baseBranch: 'main',
            },
        });
        const offStop = popover.querySelector<HTMLButtonElement>('button[data-stop="off"]')!;
        const fullStop = popover.querySelector<HTMLButtonElement>('button[data-stop="full"]')!;
        await act(async () => offStop.click());
        const restoredOff = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        expect(restoredOff).toMatchObject({
            level: 'off',
            lastActiveLevel: 'full',
            grill: true,
            review: { code: true, visual: false },
            delivery: { mode: 'merge-checkout' },
        });

        // Sliding Off -> Safe restores Safe's own customized profile (Review visual on, PR without auto-merge).
        await draw(restoredOff, onChange, {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'main',
                baseBranch: 'main',
            },
        });
        await act(async () => safeStop.click());
        const restoredSafe = onChange.mock.calls.at(-1)?.[0] as AutopilotPolicy;
        expect(restoredSafe).toMatchObject({
            level: 'safe',
            grill: false,
            review: { code: true, visual: true },
            delivery: { mode: 'pr', triage: { mergeWhenReady: false, autoReply: false } },
        });

        // Hovering/focusing the Full label shows its tooltip, and dragging previews its tooltip live.
        await act(async () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
            fullStop.focus();
        });
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
            'Full tool, site, and autonomous task permissions'
        );

        const slider = popover.querySelector<HTMLElement>('[role="slider"]')!;
        slider.getBoundingClientRect = () => ({
            left: 0,
            right: 200,
            width: 200,
            top: 0,
            bottom: 20,
            height: 20,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        });
        slider.setPointerCapture = () => {};
        slider.hasPointerCapture = () => true;
        slider.releasePointerCapture = () => {};
        await act(async () => {
            slider.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 200, pointerId: 1 })
            );
        });
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
            'Full tool, site, and autonomous task permissions'
        );
        await act(async () => {
            slider.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: 200, pointerId: 1 })
            );
        });
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'full',
                grill: false,
                review: { code: true, visual: true },
                delivery: expect.objectContaining({
                    mode: 'pr',
                    triage: expect.objectContaining({ mergeWhenReady: true }),
                }),
            })
        );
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

        await act(async () => pill().click());
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });

        expect(getGitStatus).toHaveBeenCalledTimes(1);
        await clickButton('Deliver');
        const deliveryList = [...document.body.querySelectorAll('[role="listbox"]')].at(-1)!;
        expect(deliveryList.textContent).toContain('Main worktree (next)');
        expect(deliveryList.textContent).not.toContain('Push');
    });

    it('summarizes active Autopilot features in a compact pill tooltip on focus', async () => {
        const reach = () =>
            act(async () => {
                pill().blur();
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
                pill().focus();
            });
        const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent;

        await draw({
            ...defaultAutopilotPolicy('off'),
            review: { code: true, visual: false },
        });
        await reach();
        expect(tooltip()).toBe('Off: Grill, Review code');
        expect(tooltip()).not.toContain('next message');

        await draw(defaultAutopilotPolicy('full'), vi.fn(), { appliesLater: true });
        await reach();
        expect(tooltip()).toContain('Full: Review code, Review visual, Pull Request & Merge');
        expect(tooltip()).toContain('A change applies from the next message');
    });
});
