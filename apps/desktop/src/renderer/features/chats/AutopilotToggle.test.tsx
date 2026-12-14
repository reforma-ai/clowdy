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
    ] as const)('shows the feature name and Off, Safe, Full statuses in %s', async (locale, name) => {
        const previous = getLocale();
        try {
            setLocale(locale);
            await draw(defaultAutopilotPolicy('safe'));
            const main = () => container.querySelector(`button[aria-label="${name}"]`);
            expect(main()?.textContent).toBe(name);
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
        await act(async () => toggle().click());

        expect(toggle().disabled).toBe(true);
        expect(configure().disabled).toBe(true);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('opens configuration popover, enforces Off auto-activation, adapts Delivery to git context, and configures roles', async () => {
        const onChange = vi.fn();
        const onConfigureRole = vi.fn();

        await draw(defaultAutopilotPolicy('off'), onChange, {
            gitContext: { isRepository: true, hasRemote: true, isWorktree: true, targetBranch: 'feat/v2' },
            onConfigureRole,
        });

        await act(async () => configure().click());
        const popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover).not.toBeNull();
        expect(popover.textContent).toContain('Merge into feat/v2');

        const visualCheckbox = [...popover.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')][1]!;
        await act(async () => visualCheckbox.click());
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'safe',
                review: { code: false, visual: true },
            })
        );

        const configureButtons = [...popover.querySelectorAll<HTMLButtonElement>('button')].filter(
            btn => btn.textContent === 'Configure'
        );
        await act(async () => configureButtons[0]!.click());
        expect(onConfigureRole).toHaveBeenCalledWith('review');
    });

    it('hides Delivery without a repository and reveals PR triage options under Open PR', async () => {
        const onChange = vi.fn();

        await draw(defaultAutopilotPolicy('safe'), onChange, {
            gitContext: { isRepository: false, hasRemote: false, isWorktree: false },
        });
        await act(async () => configure().click());
        let popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.textContent).not.toContain('Delivery');
        await act(async () => configure().click());

        await draw(defaultAutopilotPolicy('full'), onChange, {
            gitContext: { isRepository: true, hasRemote: true, isWorktree: false },
        });
        await act(async () => configure().click());
        popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.textContent).toContain('Triage PR');
        expect(popover.textContent).toContain('Bots only');
        expect(popover.textContent).toContain('All comments');
        expect(popover.textContent).toContain('Auto-reply');
        expect(popover.textContent).toContain('Merge when ready');
        expect(popover.textContent).not.toContain('Merge into');
    });

    it('restores lastActiveLevel Full on option toggle from Off and hides remote Delivery without a remote', async () => {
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
        expect(popover.textContent).toContain('Merge into main');
        expect(popover.textContent).not.toContain('Push');
        expect(popover.textContent).not.toContain('Open PR');

        const codeCheckbox = popover.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
        await act(async () => codeCheckbox.click());
        expect(onChange).toHaveBeenLastCalledWith(
            expect.objectContaining({
                level: 'full',
                review: { code: true, visual: false },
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

        await act(async () => configure().click());
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });

        expect(getGitStatus).toHaveBeenCalledTimes(1);
        const popover = document.body.querySelector('[role="dialog"]')!;
        expect(popover.textContent).toContain('Merge into next');
        expect(popover.textContent).not.toContain('Push');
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
