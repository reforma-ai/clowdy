// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { devicePreferences } from '../../stores/devicePreferences';
import { Markdown } from '../../stream/Markdown';
import { ChatListPreferences, chatListPreferences } from '../agents/chatListPreferences';
import { busyEnter } from '../chats/busyEnter';
import {
    ComposerBannerPreferences,
    composerBannerPreferences,
    SUMMARY_BLOCKS,
    type SummaryBlock,
} from '../chats/composerBannerPreferences';
import { IdleContextPreference, idleContextPreference } from '../chats/idleContextPreference';
import { INFO_PANEL_BLOCKS, infoPanelPreferences } from '../chats/infoPanelPreferences';
import { newChatDefaults } from '../chats/newChatDefaults';
import { RecapPreference, recapPreference } from '../chats/recapPreference';
import { swipeToReply } from '../chats/swipeReplyPreference';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { named } from './accessibleName';
import { ChatPage } from './ChatPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The babel plugin that makes the app's components observers does not run under Vitest.
const Page = observer(ChatPage);
const Message = observer(Markdown);

let container: HTMLDivElement;
let root: Root;
let store: RootStore;

const LABEL = 'Send a message while the agent is working';
const SWIPE = 'Swipe a message to reply';
const swipeSwitch = () => named<HTMLInputElement>(container, 'input', SWIPE)!;
const radio = (group: string, label: string) =>
    [...named(container, '[aria-labelledby]', group)!.querySelectorAll<HTMLElement>('[role="radio"]')].find(
        item => item.textContent === label
    )!;
const checked = (group: string) =>
    named(container, '[aria-labelledby]', group)?.querySelector('[role="radio"][aria-checked="true"]')?.textContent;
const BLOCK_TITLES: Record<SummaryBlock, string> = {
    agents: 'Show running agents',
    tasks: 'Show tasks',
    workProgress: 'Show work progress',
    ci: 'Show CI runs',
};
const blockSelect = (block: SummaryBlock) => named<HTMLElement>(container, 'button', BLOCK_TITLES[block])!;
const press = (target: HTMLElement) =>
    act(async () => {
        const pointer = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };
        target.dispatchEvent(new PointerEvent('pointerdown', pointer));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', pointer));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        target.click();
    });
const finished = () => named<HTMLInputElement>(container, 'input', 'Show completed threads')!;
const workingSummary = () => named<HTMLInputElement>(container, 'input', 'Show working summary')!;
const workProgress = () => named<HTMLInputElement>(container, 'input', 'Show work progress')!;
const select = (group: string) => named<HTMLElement>(document.body, 'button', group)!;
const choose = async (group: string, label: string) => {
    await press(select(group));
    await press(
        [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === label)!
    );
};

function reset() {
    busyEnter.setMode('steer');
    for (const block of SUMMARY_BLOCKS) composerBannerPreferences.setVisibility(block, 'always');
    swipeToReply.setEnabled(true);
    recapPreference.setEnabled(true);
    localStorage.removeItem('clowdy:devices-chat-widgets');
    devicePreferences.reload();
    const idleDefaults = new IdleContextPreference(undefined);
    idleContextPreference.setEnabled(idleDefaults.enabled);
    idleContextPreference.setThreshold(idleDefaults.threshold);
    newChatDefaults.setEngine(undefined);
    newChatDefaults.setMode(undefined);
    chatListPreferences.setShowFinishedThreads(false);
    chatListPreferences.setShowWorkingSummary(true);
    chatListPreferences.setShowWorkProgress(true);
    alwaysShowInfo.setEnabled(true);
    infoPanelPreferences.reset();
}

beforeEach(async () => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    reset();
    store = new RootStore(new FixtureTransport(), { storage: undefined });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Page />
            </RootStoreProvider>
        )
    );
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    store.dispose();
    vi.restoreAllMocks();
    reset();
});

describe('ChatPage', () => {
    it('enables idle refresh by default and keeps the threshold when turned off', async () => {
        const toggle = named<HTMLInputElement>(container, 'input', m.desktop_settings_chat_idle_context())!;
        const threshold = () =>
            named<HTMLInputElement>(container, 'input', m.desktop_settings_chat_idle_context_threshold());

        expect([toggle.checked, threshold()?.value]).toEqual([true, '200000']);
        await act(async () => {
            threshold()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true }));
        });
        await act(async () => toggle.click());
        expect(threshold()).toBeNull();

        const reloaded = new IdleContextPreference(window.localStorage);
        expect({ enabled: reloaded.enabled, threshold: reloaded.threshold }).toEqual({
            enabled: false,
            threshold: 200_010,
        });
    });

    it('changes next-message suggestions for every agent of the device', async () => {
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Suggest next messages"]')!;
        expect(input.checked).toBe(true);
        await act(async () => input.click());
        await vi.waitFor(() =>
            expect(
                store.agents.every(
                    agent => agent.settings?.find(setting => setting.id === 'promptSuggestions')?.value !== true
                )
            ).toBe(true)
        );
        expect(input.checked).toBe(false);
    });

    it('turns off the skill that teaches agents to draw widgets', async () => {
        const input = () => container.querySelector<HTMLInputElement>('input[aria-label="Generative UI"]')!;
        const skill = async () =>
            (await store.transport.getSkills()).entries.find(entry => entry.name === 'clowdy:chat-widgets');
        expect(input().checked).toBe(true);

        await act(async () => input().click());

        await vi.waitFor(() => expect(input().checked).toBe(false));
        expect((await skill())?.enabled).toBe(false);
        expect(JSON.parse(localStorage.getItem('clowdy:devices-chat-widgets')!)).toBe(false);
    });

    it('shows the archive retention of the device among its settings', async () => {
        const archive = () => select('Delete archived chats');
        await vi.waitFor(() => expect(archive().textContent).toContain('After 7 days'));
        expect(archive().closest('section')?.querySelector('h2')?.textContent).toBe('Device settings');
        await choose('Delete archived chats', 'Never');
        await vi.waitFor(() => expect(archive().textContent).toContain('Never'));
        expect(await store.transport.getArchiveRetention()).toEqual({ value: 'never' });
    });

    it('keeps worktree settings off the Chat page', () => {
        expect(named(container, 'input', 'Branch prefix')).toBeNull();
        expect(named(container, 'button', 'New chat worktree')).toBeNull();
    });

    it('offers a visibility selector for each block', () => {
        expect(container.textContent).toContain('Above the composer');
        expect(SUMMARY_BLOCKS.map(block => blockSelect(block)?.textContent)).toEqual([
            'Always',
            'Always',
            'Always',
            'Always',
        ]);
    });

    it('says what each switch does in a line with no period after it', () => {
        for (const line of [
            'Show the agents and background commands at work above the message box',
            "Show the chat's tasks and their progress above the message box",
            'Show the step checklist above the message box',
            "Show the chat's CI runs at the end of the conversation",
        ]) {
            expect(container.textContent).toContain(line);
            expect(container.textContent).not.toContain(`${line}.`);
        }
    });

    it('shows independent visibility choices in the settings', () => {
        act(() => composerBannerPreferences.setVisibility('tasks', 'hidden'));
        expect(SUMMARY_BLOCKS.map(block => blockSelect(block)?.textContent)).toEqual([
            'Always',
            'Hide',
            'Always',
            'Always',
        ]);
        expect(new ComposerBannerPreferences(window.localStorage).above).toEqual({
            agents: 'always',
            tasks: 'hidden',
            workProgress: 'always',
            ci: 'always',
        });
    });

    it('changes visibility through the menu', async () => {
        await press(blockSelect('agents'));
        const choice = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
            item => item.textContent === 'When Info is closed'
        )!;
        await press(choice);
        expect(composerBannerPreferences.above.agents).toBe('when-info-closed');
        expect(blockSelect('agents').textContent).toBe('When Info is closed');
    });

    it('offers how a message sent while the agent works goes, steering by default', () => {
        expect(checked(LABEL)).toBe('Steer');
        expect(container.textContent).toContain(
            'Steer it into the current turn, or queue it for the next one. Press Ctrl+Enter to use the other option, or right-click or hold Send to choose.'
        );
        // The tips of the choices are tooltips, not text under the row.
        expect(container.textContent).not.toContain('Steer sends your message');
    });

    it('keeps the choice for the message box', () => {
        act(() => radio(LABEL, 'Queue').click());

        expect(busyEnter.mode).toBe('queue');
        expect(checked(LABEL)).toBe('Queue');
    });

    it('offers to swipe a message to reply, on by default, with a line that says what it does and no period after it', () => {
        expect(container.textContent).toContain(SWIPE);
        expect(container.textContent).toContain('Swipe left over a message and let go to reply to it');
        expect(container.textContent).not.toContain('Swipe left over a message and let go to reply to it.');
        expect(swipeSwitch().checked).toBe(true);
        expect(swipeToReply.enabled).toBe(true);
    });

    it('keeps the swipe setting on this computer, off and on again', () => {
        act(() => swipeSwitch().click());

        expect(swipeToReply.enabled).toBe(false);
        expect(swipeSwitch().checked).toBe(false);
        expect(localStorage.getItem('clowdy:swipe-to-reply')).toBe('false');

        act(() => swipeSwitch().click());

        expect(swipeToReply.enabled).toBe(true);
        expect(swipeSwitch().checked).toBe(true);
        expect(localStorage.getItem('clowdy:swipe-to-reply')).toBe('true');
    });

    it('shows recaps by default and saves a switch that hides them from open messages', () => {
        const message = 'The build passed.';
        const recap = 'Review is next.';
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Page />
                    <Message text={`${message}\n\n:::recap\n${recap}\n:::`} allowRecap />
                </RootStoreProvider>
            )
        );
        const toggle = named<HTMLInputElement>(container, 'input', 'Show recaps')!;
        const recapShown = () => container.querySelector('[data-message-recap]')?.textContent;
        expect([new RecapPreference(undefined).enabled, toggle.checked, recapShown()]).toEqual([true, true, recap]);

        act(() => toggle.click());
        expect([toggle.checked, recapShown(), new RecapPreference(localStorage).enabled]).toEqual([
            false,
            undefined,
            false,
        ]);
        expect(container.textContent).toContain(message);
        expect(container.textContent).not.toContain(':::recap');

        act(() => toggle.click());
        expect([toggle.checked, recapShown(), new RecapPreference(localStorage).enabled]).toEqual([true, recap, true]);
    });

    it('saves new chat choices and clears them with Last used', async () => {
        expect([select('Agent').textContent, select('Agent mode').textContent]).toEqual(['Last used', 'Last used']);
        await press(select('Agent mode'));
        expect([...document.body.querySelectorAll('[role="option"]')].map(item => item.textContent)).toEqual([
            'Last used',
            'Manual',
            'Copilot',
            'Autopilot',
        ]);
        await press(select('Agent mode'));
        await choose('Agent', 'Codex');
        await choose('Agent mode', 'Manual');
        expect([newChatDefaults.engine, newChatDefaults.mode, newChatDefaults.autopilotLevel]).toEqual([
            'codex',
            'default',
            'off',
        ]);
        await choose('Agent mode', 'Autopilot');
        expect([newChatDefaults.mode, newChatDefaults.autopilotLevel]).toEqual(['autopilot', 'full']);
        await choose('Agent', 'Last used');
        await choose('Agent mode', 'Last used');
        expect([newChatDefaults.engine, newChatDefaults.mode, newChatDefaults.autopilotLevel]).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
    });

    it('shows an unavailable saved agent outside the choices', () => {
        act(() => newChatDefaults.setEngine('removed-agent'));
        expect(select('Agent').textContent).toBe('removed-agent (unavailable)');
    });

    it('omits unavailable agents from the choices even when saved', async () => {
        act(() => {
            store.agents.find(agent => agent.id === 'codex')!.status = 'missing';
            store.agents.find(agent => agent.id === 'grok')!.enabled = false;
            newChatDefaults.setEngine('codex');
        });
        expect(select('Agent').textContent).toBe('Codex (unavailable)');
        await press(select('Agent'));
        const unavailable = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
            item => item.textContent === 'Codex'
        );
        expect(unavailable).toBeUndefined();
        expect(
            [...document.body.querySelectorAll('[role="option"]')].some(item => item.textContent === 'Grok Build')
        ).toBe(false);
        await press(
            [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
                item => item.textContent === 'Last used'
            )!
        );
        expect(newChatDefaults.engine).toBeUndefined();
    });

    it('removes the Configure button from New chats while keeping Agent mode selection', async () => {
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
        await act(async () => undefined);

        const sections = [...container.querySelectorAll('section')];
        expect(sections.map(section => section.querySelector('h2')?.textContent)).not.toContain('Permissions');

        const newChats = sections.find(section => section.querySelector('h2')?.textContent === 'New chats')!;
        expect(newChats).toBeDefined();
        const text = newChats.textContent ?? '';
        expect(text).not.toContain('Agent permissions');
        const positions = ['Agent', 'Agent mode'].map(label => text.indexOf(label));
        expect(positions.every(pos => pos >= 0)).toBe(true);
        expect(positions).toEqual([...positions].sort((a, b) => a - b));
        expect(text).not.toContain('Title provider');

        const configure = [...newChats.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent?.trim() === 'Configure'
        );
        expect(configure).toBeUndefined();

        await press(select('Agent mode'));
        await press(
            [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
                item => item.textContent === 'Copilot'
            )!
        );
        expect(newChatDefaults.autopilotLevel).toBe('safe');
    });

    it('keeps what belongs to a device after the preferences of this window', () => {
        const sections = [...container.querySelectorAll('section h2')].map(heading => heading.textContent);
        expect(sections.at(-1)).toBe('Device settings');
    });

    it('keeps the finished threads filter and removes the automatic chat sort setting', () => {
        expect(container.querySelector('[aria-label="Sort chats by"]')).toBeNull();
        expect(finished().checked).toBe(false);

        act(() => finished().click());
        expect(chatListPreferences.showFinishedThreads).toBe(true);
        expect(finished().checked).toBe(true);
    });

    it('offers all three options of the Agents list, in the order of the Display menu, with its wording', () => {
        const text = workProgress().closest('section')!.textContent!;
        const lines = [
            'Show working summary',
            'Shows working agent counts under collapsed chats',
            'Show completed threads',
            'Keeps finished delegated work in the chat list',
            'Show work progress',
            'Shows step progress on chat rows',
        ];

        for (const line of lines) {
            expect(text).toContain(line);
            expect(text).not.toContain(`${line}.`);
        }
        expect(lines.map(line => text.indexOf(line))).toEqual(
            lines.map(line => text.indexOf(line)).sort((a, b) => a - b)
        );
        expect([finished().checked, workingSummary().checked, workProgress().checked]).toEqual([false, true, true]);
    });

    it('keeps Show working summary on this computer, off and on again', () => {
        act(() => workingSummary().click());

        expect(chatListPreferences.showWorkingSummary).toBe(false);
        expect(workingSummary().checked).toBe(false);
        expect(localStorage.getItem('clowdy:show-working-summary')).toBe('false');
        expect(new ChatListPreferences(window.localStorage).showWorkingSummary).toBe(false);
        // The other two are left as they were.
        expect([finished().checked, workProgress().checked]).toEqual([false, true]);

        act(() => workingSummary().click());

        expect(chatListPreferences.showWorkingSummary).toBe(true);
        expect(workingSummary().checked).toBe(true);
        expect(localStorage.getItem('clowdy:show-working-summary')).toBe('true');
    });

    it('lets you toggle Always show chat info and edit Info panel sections in a dialog', async () => {
        const infoSection = container.querySelector('[data-settings-search-id="chat.info-panel"]')!;
        expect(infoSection).not.toBeNull();
        expect(infoSection.textContent).toContain('Info panel');

        const alwaysShowSwitch = named<HTMLInputElement>(infoSection, 'input', 'Always show chat info')!;
        expect(alwaysShowSwitch.checked).toBe(true);
        act(() => alwaysShowSwitch.click());
        expect(alwaysShowInfo.enabled).toBe(false);
        expect(alwaysShowSwitch.checked).toBe(false);

        // Section visibility and order controls live inside the modal, not inline on the Chat page.
        expect(infoSection.querySelector('[aria-label="Info panel sections"]')).toBeNull();

        const sectionsRow = infoSection.querySelector('[data-settings-search-id="chat.info-panel-sections"]')!;
        expect(sectionsRow).not.toBeNull();
        const editButton = [...sectionsRow.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent === 'Edit'
        )!;
        await press(editButton);

        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(dialog).not.toBeNull();

        const contextSwitch = named<HTMLInputElement>(dialog, 'input', 'Context usage')!;
        expect(contextSwitch.checked).toBe(true);
        act(() => contextSwitch.click());
        expect(infoPanelPreferences.isShown('context')).toBe(false);
        expect(contextSwitch.checked).toBe(false);

        const sortable = dialog.querySelector('[aria-label="Info panel sections"]')!;
        const items = [...sortable.querySelectorAll<HTMLInputElement>('input[type="checkbox"][role="switch"]')];
        expect(items).toHaveLength(INFO_PANEL_BLOCKS.length);

        const lastRunSwitch = named<HTMLInputElement>(sortable, 'input', 'Last run')!;
        expect(lastRunSwitch.checked).toBe(false);
        act(() => lastRunSwitch.click());
        expect(infoPanelPreferences.isShown('lastRun')).toBe(true);
        expect(lastRunSwitch.checked).toBe(true);

        const commandsSwitch = named<HTMLInputElement>(sortable, 'input', 'Commands and links')!;
        expect(commandsSwitch.checked).toBe(true);
        act(() => commandsSwitch.click());
        expect(infoPanelPreferences.isShown('commands')).toBe(false);
        expect(commandsSwitch.checked).toBe(false);

        const changesHandle = sortable.querySelector<HTMLButtonElement>('button[aria-label="Reorder Source control"]')!;
        act(() => {
            changesHandle.focus();
            changesHandle.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
            );
        });
        expect(infoPanelPreferences.order.slice(0, 2)).toEqual(['commands', 'changes']);
        expect(document.activeElement).toBe(
            sortable.querySelector<HTMLButtonElement>('button[aria-label="Reorder Source control"]')
        );

        act(() => {
            document.activeElement?.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })
            );
        });
        expect(infoPanelPreferences.order.slice(0, 2)).toEqual(['changes', 'commands']);

        const resetButton = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent === 'Reset'
        )!;
        await press(resetButton);
        expect(infoPanelPreferences.isShown('context')).toBe(true);
        expect(infoPanelPreferences.isShown('lastRun')).toBe(false);
        expect(infoPanelPreferences.isShown('commands')).toBe(true);

        const doneButton = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent === 'Done'
        )!;
        await press(doneButton);
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });
});
