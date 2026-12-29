// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { getLocale, setLocale } from '@clowdy/i18n';
import {
    type AutopilotLevel,
    type AutopilotLevelProfiles,
    type AutopilotPolicy,
    type AutopilotPreferences,
    defaultAutopilotPolicy,
    preferencesFromAutopilotPolicy,
} from '@clowdy/protocol';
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

const pill = () => container.querySelector<HTMLButtonElement>('button[aria-label="Agent mode"]')!;

const draw = (
    policy: AutopilotPolicy,
    onChange = vi.fn(),
    options: {
        isDisabled?: boolean;
        gitContext?: AutopilotGitContext;
        profiles?: Partial<AutopilotLevelProfiles>;
        spaceProfiles?: Partial<AutopilotLevelProfiles>;
        spaceName?: string;
        onProfilesChange?: (next: Partial<AutopilotLevelProfiles>) => void;
        onApplyProfileToAll?: (level: AutopilotLevel, preferences: AutopilotPreferences) => Promise<boolean> | void;
        onConfigureRole?: (role: 'review' | 'design') => void;
    } = {}
) =>
    act(async () => {
        root.render(
            <AutopilotToggle
                policy={policy}
                profiles={options.profiles}
                spaceProfiles={options.spaceProfiles}
                spaceName={options.spaceName}
                isDisabled={options.isDisabled}
                gitContext={options.gitContext}
                onConfigureRole={options.onConfigureRole}
                onProfilesChange={options.onProfilesChange}
                onApplyProfileToAll={options.onApplyProfileToAll}
                onChange={onChange}
            />
        );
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

function clickMenuItem(text: string) {
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="option"], [role="menuitemcheckbox"]')];
    const match = items.find(item => item.textContent?.includes(text));
    if (!match) {
        throw new Error(`Menu item "${text}" not found`);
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

function clickButton(label: string, exactText = false) {
    const button = exactText
        ? [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
              candidate => candidate.textContent?.trim() === label
          )
        : document.body.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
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

beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    localStorage.clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

describe('AutopilotToggle', () => {
    it.each([
        ['en', 'Agent mode', 'Manual'],
        ['es', 'Modo de agente', 'Manual'],
        ['ru', 'Режим агента', 'Manual'],
    ] as const)(
        'renders a single select pill showing the active mode label in %s',
        async (locale, name, manualLabel) => {
            const previous = getLocale();
            try {
                setLocale(locale);
                await draw(defaultAutopilotPolicy('safe'));
                const main = () => container.querySelector(`button[aria-label="${name}"]`);
                expect(container.querySelectorAll('button')).toHaveLength(1);
                expect(main()?.textContent).toBe('Copilot');
                expect(main()?.querySelectorAll('svg')).toHaveLength(2);
                const safeIcon = main()?.querySelector('svg')?.innerHTML;

                await draw({ ...defaultAutopilotPolicy('safe'), grill: true });
                expect(main()?.textContent).toBe('Copilot');

                await draw(defaultAutopilotPolicy('full'));
                expect(main()?.textContent).toBe('Autopilot');
                const fullIcon = main()?.querySelector('svg')?.innerHTML;

                await draw({ ...defaultAutopilotPolicy('full'), grill: true });
                expect(main()?.textContent).toBe('Autopilot');

                await draw(defaultAutopilotPolicy('off'));
                expect(main()?.textContent).toBe(manualLabel);
                const offIcon = main()?.querySelector('svg')?.innerHTML;
                expect(new Set([safeIcon, fullIcon, offIcon]).size).toBe(3);

                await draw({
                    ...defaultAutopilotPolicy('off'),
                    grill: false,
                    review: { code: true, visual: false },
                    delivery: { ...defaultAutopilotPolicy('off').delivery, mode: 'merge-checkout' },
                });
                expect(main()?.textContent).toBe(manualLabel);

                await draw({ ...defaultAutopilotPolicy('off'), grill: false });
                expect(main()?.textContent).toBe(manualLabel);
            } finally {
                act(() => setLocale(previous));
            }
        }
    );

    it('quick-toggles Manual <-> last active policy on Cmd+Click without opening the popover', async () => {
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
        expect(onChange).toHaveBeenLastCalledWith(defaultAutopilotPolicy('full'));

        // With per-level profiles saved, Cmd+Click Manual <-> Full restores each mode's own choices.
        const fullWithGrill: AutopilotPolicy = { ...fullTweaked, grill: true };
        writeAutopilotProfile('full', {
            permissions: 'full',
            grill: true,
            review: { code: true, visual: false },
            delivery: fullWithGrill.delivery,
        });
        writeAutopilotProfile('off', {
            permissions: 'accept-edits',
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
            permissions: 'accept-edits',
            grill: false,
            review: { code: false, visual: false },
            delivery: { mode: 'keep' },
        });
        await draw(savedOff, onChange);
        await cmdClick(pill());
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'full',
                permissions: 'full',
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

        await act(async () => pill().click());
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

        await act(async () => {
            const trigger = pill();
            trigger.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
            trigger.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
            trigger.click();
        });
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });

    it('renders compact popover with Manual/Safe/Full slider, live summary, stop tooltips, and drag preview', async () => {
        const onChange = vi.fn();

        await draw(defaultAutopilotPolicy('off'), onChange, {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'feat/v2',
                baseBranch: 'main',
            },
        });

        await act(async () => pill().click());
        const popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.querySelector('h3')?.textContent).toBe('Manual mode');
        expect(popover.textContent).toContain('Manual');
        expect(popover.textContent).toContain('Copilot');
        expect(popover.textContent).toContain('Autopilot');
        expect(popover.querySelector('button[aria-label="Configure"]')).not.toBeNull();
        expect(popover.textContent).toContain('Grills decisions with you and commits to current branch');
        expect(popover.querySelector('input[type="checkbox"]')).toBeNull();

        const fullStop = popover.querySelector<HTMLButtonElement>('button[data-stop="full"]')!;
        await act(async () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
            fullStop.focus();
        });
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
            'Runs autonomously; allows auto-merge and PR replies'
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
            fullStop.blur();
            slider.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 200, pointerId: 1 })
            );
        });
        expect(popover.querySelector('h3')?.textContent).toBe('Autopilot mode');
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
        await act(async () => {
            slider.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: 200, pointerId: 1 })
            );
        });
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'full',
                permissions: 'full',
                delivery: expect.objectContaining({
                    mode: 'pr',
                    triage: expect.objectContaining({ mergeWhenReady: false }),
                }),
            })
        );
    });

    it('opens 3-tab Configure modal with per-mode restrictions, role config, and isolated profile memory', async () => {
        const onChange = vi.fn();
        const onProfilesChange = vi.fn();
        const onConfigureRole = vi.fn();

        await draw(defaultAutopilotPolicy('safe'), onChange, {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'next',
                baseBranch: 'main',
            },
            onProfilesChange,
            onConfigureRole,
        });

        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);

        const modal = document.body.querySelector('[role="dialog"]')!;
        expect(modal).not.toBeNull();
        expect(modal.textContent).toContain('Agent permissions');
        expect(modal.textContent).toContain('Allow and prefer tests and checks for meaningful changes');
        expect(modal.textContent).toContain('Allow and prefer checking meaningful changes with a review agent');
        expect(modal.textContent).toContain('Allow and prefer live app or browser UI checks when needed');
        expect(modal.textContent).toContain('Deliver');
        expect(modal.textContent!.indexOf('Deliver')).toBeLessThan(modal.textContent!.indexOf('Agent permissions'));
        expect([...modal.querySelectorAll('button')].some(button => button.textContent?.trim() === 'Done')).toBe(false);

        // Active Safe tab allows Full access while omitting Pull Request & Merge.
        await clickButton('Agent permissions');
        const safePermList = [...document.body.querySelectorAll('[role="listbox"]')].at(-1)!;
        expect(safePermList.textContent).toContain('Accept edits');
        expect(safePermList.textContent).toContain('Smart approval');
        expect(safePermList.textContent).toContain('Full access');
        await clickMenuItem('Accept edits');

        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'safe',
                permissions: 'accept-edits',
            })
        );
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                safe: expect.objectContaining({ permissions: 'accept-edits' }),
            })
        );

        await clickButton('Deliver');
        const safeDeliveryList = [...document.body.querySelectorAll('[role="listbox"]')].at(-1)!;
        expect(safeDeliveryList.textContent).toContain('Pull Request to main');
        expect(safeDeliveryList.textContent).not.toContain('Pull Request & Merge');
        await clickMenuItem('Pull Request to main');

        // Safe tab allows Auto-reply when watching bots only, and hides/clamps it once humans are enabled.
        await clickButton('Triage');
        const safeTriageMenu = [...document.body.querySelectorAll('[role="menu"]')].at(-1)!;
        expect(safeTriageMenu.textContent).toContain('Resolve conflicts');
        expect(safeTriageMenu.textContent).toContain('Auto-reply to comments');
        await clickMenuItem('Resolve human comments');
        expect(safeTriageMenu.textContent).not.toContain('Auto-reply to comments');
        await clickMenuItem('Resolve human comments');
        expect(safeTriageMenu.textContent).toContain('Auto-reply to comments');
        await act(async () => {
            safeTriageMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });

        // Switch to Manual tab: does NOT switch active chat policy, allows Full access, hides PR delivery.
        const onChangeCallsBeforeManual = onChange.mock.calls.length;
        await clickButton('Manual', true);
        await clickButton('Deliver');
        const manualDeliveryList = [...document.body.querySelectorAll('[role="listbox"]')].at(-1)!;
        expect(manualDeliveryList.textContent).toContain("Don't commit");
        expect(manualDeliveryList.textContent).toContain('Main worktree (next)');
        expect(manualDeliveryList.textContent).not.toContain('Pull Request');
        await clickMenuItem("Don't commit");
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                off: expect.objectContaining({
                    delivery: expect.objectContaining({ mode: 'none' }),
                }),
            })
        );
        await clickButton('Deliver');
        await clickMenuItem('Main worktree (next)');
        await clickCheckbox('Review code');
        await clickCheckbox('Run tests');

        expect(onChange.mock.calls.length).toBe(onChangeCallsBeforeManual);
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                off: expect.objectContaining({
                    tests: false,
                    review: { code: true, visual: false },
                    delivery: expect.objectContaining({ mode: 'merge-checkout' }),
                }),
                safe: expect.objectContaining({
                    permissions: 'accept-edits',
                    delivery: expect.objectContaining({ mode: 'pr' }),
                }),
            })
        );

        // Autopilot tab includes Pull Request & Merge and Auto-reply, with icons on each triage item.
        await clickButton('Autopilot', true);
        await clickButton('Deliver');
        const fullDeliveryList = [...document.body.querySelectorAll('[role="listbox"]')].at(-1)!;
        expect(fullDeliveryList.textContent).toContain('Pull Request & Merge');
        await act(async () => {
            fullDeliveryList.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        await clickButton('Triage');
        const fullTriageMenu = [...document.body.querySelectorAll('[role="menu"]')].at(-1)!;
        expect(fullTriageMenu.textContent).toContain('Auto-reply to comments');
        const fullTriageItems = [...fullTriageMenu.querySelectorAll('[role="menuitemcheckbox"]')];
        expect(fullTriageItems).toHaveLength(4);
        expect(fullTriageItems.every(item => item.querySelector('svg') !== null)).toBe(true);
        await act(async () => {
            fullTriageMenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });

        // Clicking role configure inside the modal closes modal and forwards to onConfigureRole.
        const configureCode = modal.querySelector<HTMLButtonElement>('button[aria-label="Configure: Review code"]')!;
        await act(async () => configureCode.click());
        expect(onConfigureRole).toHaveBeenCalledWith('review');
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
            grill: false,
            delivery: { ...defaultAutopilotPolicy('off').delivery, mode: 'none' },
        });
        await reach();
        expect(tooltip()).toBe("Manual modeDoesn't ask about decisions and leaves changes uncommitted");

        await draw({
            ...defaultAutopilotPolicy('off'),
            tests: false,
            review: { code: true, visual: false },
        });
        await reach();
        expect(tooltip()).toBe(
            'Manual modeGrills decisions with you, prefers skipping tests, reviews code, and commits to current branch'
        );

        await draw(defaultAutopilotPolicy('full'));
        await reach();
        expect(tooltip()).toBe(
            "Autopilot modeDoesn't ask about decisions, reviews code and UI, and opens PR to main with full triage and auto-reply"
        );

        // Stale per-chat fields on an existing chat are overridden by global profiles.
        await draw(
            {
                ...defaultAutopilotPolicy('off'),
                review: { code: true, visual: false },
            },
            vi.fn(),
            { profiles: {} }
        );
        await reach();
        expect(tooltip()).toBe('Manual modeGrills decisions with you and commits to current branch');

        // Copilot (safe) summary defaults to grilling even when `grill` is omitted.
        await draw({ ...defaultAutopilotPolicy('safe'), grill: undefined });
        await reach();
        expect(tooltip()).toContain('Grills decisions with you');
    });

    it('warns per mode when Main worktree delivery targets the base branch on a remote repo', async () => {
        const offDefaults = defaultAutopilotPolicy('off');
        const safeDefaults = defaultAutopilotPolicy('safe');
        const fullDefaults = defaultAutopilotPolicy('full');
        const policy: AutopilotPolicy = {
            ...safeDefaults,
            delivery: { ...safeDefaults.delivery, mode: 'merge-checkout' },
        };
        const profiles: Partial<AutopilotLevelProfiles> = {
            off: {
                permissions: offDefaults.permissions ?? 'auto',
                grill: offDefaults.grill ?? true,
                tests: offDefaults.tests ?? true,
                review: offDefaults.review,
                delivery: { ...offDefaults.delivery, mode: 'merge-checkout' },
            },
            safe: {
                permissions: safeDefaults.permissions ?? 'full',
                grill: safeDefaults.grill ?? true,
                tests: safeDefaults.tests ?? true,
                review: safeDefaults.review,
                delivery: { ...safeDefaults.delivery, mode: 'merge-checkout' },
            },
            full: {
                permissions: fullDefaults.permissions ?? 'full',
                grill: fullDefaults.grill ?? false,
                tests: fullDefaults.tests ?? true,
                review: fullDefaults.review,
                delivery: { ...fullDefaults.delivery, mode: 'merge-checkout' },
            },
        };

        await draw(policy, vi.fn(), {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'main',
                baseBranch: 'main',
            },
            profiles,
        });

        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);

        const modal = document.body.querySelector('[role="dialog"]')!;
        expect(modal.textContent).toContain(
            'Main worktree is on main; if it is protected, opens a Pull Request instead'
        );

        await clickButton('Deliver');
        const list = [...document.body.querySelectorAll('[role="listbox"]')].at(-1)!;
        expect(list.textContent).toContain(
            'Main worktree is on main; if it is protected, opens a Pull Request instead'
        );
        await act(async () => {
            list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });

        await clickButton('Manual', true);
        expect(modal.textContent).toContain(
            'Main worktree is on main; if it is protected, commits stay on your branch'
        );

        await clickButton('Autopilot', true);
        expect(modal.textContent).toContain(
            'Main worktree is on main; if it is protected, opens and merges a Pull Request instead'
        );

        for (const openModal of [...Modal.opened].reverse()) await act(async () => openModal.close(false));

        await draw(policy, vi.fn(), {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'next',
                baseBranch: 'main',
            },
            profiles,
        });
        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);

        const nextModal = document.body.querySelector('[role="dialog"]')!;
        expect(nextModal.textContent).not.toContain('Main worktree is on');

        for (const openModal of [...Modal.opened].reverse()) await act(async () => openModal.close(false));

        // Local-only repo (hasRemote: false): no protected-remote warning even when targeting baseBranch.
        await draw(policy, vi.fn(), {
            gitContext: {
                isRepository: true,
                hasRemote: false,
                isWorktree: true,
                targetBranch: 'main',
                baseBranch: 'main',
            },
            profiles,
        });
        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);
        expect(document.body.querySelector('[role="dialog"]')!.textContent).not.toContain('Main worktree is on');

        for (const openModal of [...Modal.opened].reverse()) await act(async () => openModal.close(false));

        // Undefined targetBranch / omitted gitContext: do not assume main worktree targets baseBranch.
        await draw(policy, vi.fn(), { profiles });
        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);
        expect(document.body.querySelector('[role="dialog"]')!.textContent).not.toContain('Main worktree is on');

        for (const openModal of [...Modal.opened].reverse()) await act(async () => openModal.close(false));

        // Different delivery mode selected: inline warning hidden, but Deliver dropdown option explains protected fallback.
        const keepPolicy: AutopilotPolicy = {
            ...safeDefaults,
            delivery: { ...safeDefaults.delivery, mode: 'keep' },
        };
        await draw(keepPolicy, vi.fn(), {
            gitContext: {
                isRepository: true,
                hasRemote: true,
                isWorktree: true,
                targetBranch: 'main',
                baseBranch: 'main',
            },
            profiles: { ...profiles, safe: { ...profiles.safe!, delivery: keepPolicy.delivery } },
        });
        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);
        expect(document.body.querySelector('[role="dialog"]')!.textContent).not.toContain('Main worktree is on');
        await clickButton('Deliver');
        const keepList = [...document.body.querySelectorAll('[role="listbox"]')].at(-1)!;
        expect(keepList.textContent).toContain(
            'Main worktree is on main; if it is protected, opens a Pull Request instead'
        );
    });

    it('configures per-mode auto-answer timeout under Grill when Grill is enabled', async () => {
        const onChange = vi.fn();
        const onProfilesChange = vi.fn();

        await draw(defaultAutopilotPolicy('safe'), onChange, { onProfilesChange });
        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);

        const modal = document.body.querySelector('[role="dialog"]')!;
        const timeoutInput = () =>
            modal.querySelector<HTMLInputElement>('input[aria-label="Auto-answer after, minutes"]');
        expect(timeoutInput()?.value).toBe('10');

        await act(async () => {
            const input = timeoutInput()!;
            input.focus();
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '12');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            input.blur();
        });

        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'safe',
                grill: true,
                grillTimeoutMinutes: 12,
            })
        );
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                safe: expect.objectContaining({
                    grill: true,
                    grillTimeoutMinutes: 12,
                }),
            })
        );

        // Manual defaults to Grill on with 0 minutes; turning Grill off hides the timeout field.
        await clickButton('Manual', true);
        expect(timeoutInput()?.value).toBe('0');
        await clickCheckbox('Grill');
        expect(timeoutInput()).toBeNull();

        // Autopilot defaults to Grill off (timeout hidden); enabling Grill reveals the 10-minute default.
        await clickButton('Autopilot', true);
        expect(timeoutInput()).toBeNull();
        await clickCheckbox('Grill');
        expect(timeoutInput()?.value).toBe('10');
    });

    it('shows space scope notice, saves only space overrides per tab, and confirms Apply to all spaces for the active tab', async () => {
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            return this.isConnected ? new DOMRect(10, 10, 200, 100) : new DOMRect(0, 0, 0, 0);
        });
        vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
            return (this.isConnected ? [new DOMRect(10, 10, 200, 100)] : []) as unknown as DOMRectList;
        });

        const onChange = vi.fn();
        const onProfilesChange = vi.fn();
        const onApplyProfileToAll = vi.fn(async () => true);

        const globalProfiles: Partial<AutopilotLevelProfiles> = {
            off: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')), permissions: 'full' },
            safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false },
        };

        await draw(defaultAutopilotPolicy('safe'), onChange, {
            profiles: globalProfiles,
            spaceProfiles: {},
            spaceName: 'Reforma',
            onProfilesChange,
            onApplyProfileToAll,
        });

        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);

        const modal = document.body.querySelector('[role="dialog"]')!;
        expect(modal.textContent).toContain('Settings apply only to the "Reforma" space');
        expect(modal.textContent).toContain('Apply to all spaces');

        // Unedited Copilot tab inherits global `grill: false`.
        await clickCheckbox('Grill');
        expect(onProfilesChange).toHaveBeenLastCalledWith({
            safe: expect.objectContaining({ grill: true }),
        });
        // Unedited Manual tab must not be copied into the space overrides map.
        expect(onProfilesChange.mock.calls.at(-1)?.[0]).not.toHaveProperty('off');

        // Clicking Apply to all spaces opens a confirmation dialog and only applies once confirmed.
        await clickButton('Apply to all spaces', true);
        await vi.waitFor(() => {
            expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();
        });
        const confirmDialog = [...document.body.querySelectorAll('[role="alertdialog"]')].at(-1)!;
        expect(confirmDialog.textContent).toContain('Apply Copilot settings to all spaces?');
        expect(onApplyProfileToAll).not.toHaveBeenCalled();

        const confirmBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent?.trim() === 'Apply to all spaces'
        )!;
        await act(async () => {
            confirmBtn.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            confirmBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            confirmBtn.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            confirmBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            confirmBtn.click();
        });
        expect(onApplyProfileToAll).toHaveBeenCalledTimes(1);
        expect(onApplyProfileToAll).toHaveBeenCalledWith('safe', expect.objectContaining({ grill: true }));
    });

    it('configures Continue open tasks and Wake on CI across Manual, Copilot, and Autopilot tabs', async () => {
        const onChange = vi.fn();
        const onProfilesChange = vi.fn();

        await draw(defaultAutopilotPolicy('safe'), onChange, { onProfilesChange });
        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);

        const modal = document.body.querySelector('[role="dialog"]')!;
        const continueSwitch = () =>
            modal.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Continue open tasks"]');
        const ciSelectTrigger = () => modal.querySelector<HTMLButtonElement>('button[aria-label*="Wake on CI"]');

        // Copilot defaults: Continue open tasks on, Wake on CI = All results.
        expect(continueSwitch()?.checked).toBe(true);
        expect(ciSelectTrigger()?.textContent).toContain('All results');

        await clickCheckbox('Continue open tasks');
        expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'safe', continueTasks: false }));
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({ safe: expect.objectContaining({ continueTasks: false }) })
        );

        await act(async () => ciSelectTrigger()!.click());
        const failuresOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(option =>
            option.textContent?.includes('Failures only')
        )!;
        await act(async () => failuresOption.click());
        expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ level: 'safe', ciWake: 'failures' }));
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({ safe: expect.objectContaining({ ciWake: 'failures' }) })
        );

        // Manual defaults: Continue open tasks off, Wake on CI = Off, both configurable.
        await clickButton('Manual', true);
        expect(continueSwitch()?.checked).toBe(false);
        expect(ciSelectTrigger()?.textContent).toContain('Off');
        await clickCheckbox('Continue open tasks');
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({ off: expect.objectContaining({ continueTasks: true }) })
        );
        await act(async () => ciSelectTrigger()!.click());
        const manualAllOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(option =>
            option.textContent?.includes('All results')
        )!;
        await act(async () => manualAllOption.click());
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({ off: expect.objectContaining({ ciWake: 'all' }) })
        );

        // Autopilot defaults: Continue open tasks on, Wake on CI = All results, both configurable.
        await clickButton('Autopilot', true);
        expect(continueSwitch()?.checked).toBe(true);
        expect(ciSelectTrigger()?.textContent).toContain('All results');
        await clickCheckbox('Continue open tasks');
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({ full: expect.objectContaining({ continueTasks: false }) })
        );
        await act(async () => ciSelectTrigger()!.click());
        const fullOffOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(option =>
            option.textContent?.includes('Update the CI card only')
        )!;
        await act(async () => fullOffOption.click());
        expect(onProfilesChange).toHaveBeenLastCalledWith(
            expect.objectContaining({ full: expect.objectContaining({ ciWake: 'off' }) })
        );
    });

    it('hides Wake on CI when the space has no git repository or no remote', async () => {
        await draw(defaultAutopilotPolicy('safe'), vi.fn(), {
            gitContext: { isRepository: true, hasRemote: false, isWorktree: false },
        });
        await act(async () => pill().click());
        await clickButton('Configure');
        await act(async () => undefined);

        const modal = document.body.querySelector('[role="dialog"]')!;
        expect(modal.querySelector('input[type="checkbox"][aria-label="Continue open tasks"]')).not.toBeNull();
        expect(modal.querySelector('button[aria-label*="Wake on CI"]')).toBeNull();
    });
});
