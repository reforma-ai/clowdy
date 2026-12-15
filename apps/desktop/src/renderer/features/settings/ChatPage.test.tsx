// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { Markdown } from '../../stream/Markdown';
import { ChatListPreferences, chatListPreferences } from '../agents/chatListPreferences';
import { busyEnter } from '../chats/busyEnter';
import {
    ComposerBannerPreferences,
    composerBannerPreferences,
    SUMMARY_BLOCKS,
    type SummaryBlock,
} from '../chats/composerBannerPreferences';
import { newChatDefaults } from '../chats/newChatDefaults';
import { RecapPreference, recapPreference } from '../chats/recapPreference';
import { swipeToReply } from '../chats/swipeReplyPreference';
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
    changes: 'Show last run changes',
    tasks: 'Show tasks',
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
const unusedWorktrees = () => named<HTMLInputElement>(container, 'input', 'Show unused worktrees')!;
const select = (group: string) => named<HTMLElement>(container, 'button', group)!;
const choose = async (group: string, label: string) => {
    await press(select(group));
    await press(
        [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === label)!
    );
};

/** The choice of a stacked menu: its label and its description are one option, so it is found by the label it starts with. */
const choosePreset = async (group: string, label: string) => {
    await press(select(group));
    await press(
        [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(item =>
            item.textContent?.startsWith(label)
        )!
    );
};

function reset() {
    busyEnter.setMode('steer');
    for (const block of SUMMARY_BLOCKS) composerBannerPreferences.setVisibility(block, 'always');
    swipeToReply.setEnabled(true);
    recapPreference.setEnabled(true);
    newChatDefaults.setEngine(undefined);
    newChatDefaults.setMode(undefined);
    chatListPreferences.setShowFinishedThreads(true);
    chatListPreferences.setShowWorkingSummary(true);
    chatListPreferences.setShowUnusedWorktrees(false);
}

beforeEach(async () => {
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

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
    reset();
});

describe('ChatPage', () => {
    it('changes next-message suggestions globally', async () => {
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

    it('shows the global archive retention in Chat settings', async () => {
        const archive = () => select('Delete archived chats');
        await vi.waitFor(() => expect(archive().textContent).toContain('After 30 days'));
        expect(archive().closest('section')?.querySelector('h2')?.textContent).toBe('Archived chats');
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
        expect(SUMMARY_BLOCKS.map(block => blockSelect(block)?.textContent)).toEqual(['Always', 'Always', 'Always']);
    });

    it('says what each switch does in a line with no period after it', () => {
        for (const line of [
            'Show the agents and background commands at work above the message box',
            'Show changed files above the message box after the agent finishes',
            "Show the chat's tasks and their progress above the message box",
        ]) {
            expect(container.textContent).toContain(line);
            expect(container.textContent).not.toContain(`${line}.`);
        }
    });

    it('shows independent visibility choices in the settings', () => {
        act(() => composerBannerPreferences.setVisibility('changes', 'when-info-closed'));
        act(() => composerBannerPreferences.setVisibility('tasks', 'hidden'));
        expect(SUMMARY_BLOCKS.map(block => blockSelect(block)?.textContent)).toEqual([
            'Always',
            'When Info is closed',
            'Hide',
        ]);
        expect(new ComposerBannerPreferences(window.localStorage).above).toEqual({
            agents: 'always',
            changes: 'when-info-closed',
            tasks: 'hidden',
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
            'Steer it into the current turn, or queue it for the next one. Press Ctrl+Enter to use the other option.'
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
        expect([select('Agent').textContent, select('Autopilot').textContent]).toEqual(['Last used', 'Last used']);
        await choose('Agent', 'Codex');
        await choose('Autopilot', 'Off');
        expect([newChatDefaults.engine, newChatDefaults.mode, newChatDefaults.autopilotLevel]).toEqual([
            'codex',
            'default',
            'off',
        ]);
        await choose('Autopilot', 'Full');
        expect([newChatDefaults.mode, newChatDefaults.autopilotLevel]).toEqual(['autopilot', 'full']);
        await choose('Agent', 'Last used');
        await choose('Autopilot', 'Last used');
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
            store.agents.find(agent => agent.id === 'cursor')!.enabled = false;
            newChatDefaults.setEngine('codex');
        });
        expect(select('Agent').textContent).toBe('Codex (unavailable)');
        await press(select('Agent'));
        const unavailable = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
            item => item.textContent === 'Codex'
        );
        expect(unavailable).toBeUndefined();
        expect([...document.body.querySelectorAll('[role="option"]')].some(item => item.textContent === 'Cursor')).toBe(
            false
        );
        await press(
            [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
                item => item.textContent === 'Last used'
            )!
        );
        expect(newChatDefaults.engine).toBeUndefined();
    });

    it('offers one permission choice for every agent, on Full access to begin with, and says which agents cannot follow it', async () => {
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
        await act(async () => undefined);

        expect(select('Agent permissions').textContent).toBe('Full access');
        // Full access is what every agent has, so there is nothing to say under the row.
        expect(container.textContent).not.toContain('Not available in');

        const command = vi.spyOn(store, 'command');

        await choosePreset('Agent permissions', 'Smart approval');

        expect(command).toHaveBeenCalledWith({ type: 'agents.setPermission', preset: 'auto' });
        await vi.waitFor(() => expect(store.agents.every(agent => agent.permissions?.global === 'auto')).toBe(true));
        expect(select('Agent permissions').textContent).toBe('Smart approval');
        // Cursor has the client's pair, which has no Smart approval.
        expect(container.textContent).toContain('Not available in Cursor, which runs on Full access');

        await choosePreset('Agent permissions', 'Accept edits');
        await vi.waitFor(() => expect(select('Agent permissions').textContent).toBe('Accept edits'));
        expect(container.textContent).toContain('Not available in Cursor, which runs on Full access');
    });

    it('offers only the three current presets, while preserving a legacy saved Ask selection until it is changed', async () => {
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
        await act(async () => {
            await store.command({ type: 'agents.setPermission', preset: 'ask' });
            await store.refreshAgents();
        });
        expect(select('Agent permissions').textContent).toBe('Ask for approval');

        await choosePreset('Agent permissions', 'Accept edits');
        await vi.waitFor(() => expect(select('Agent permissions').textContent).toBe('Accept edits'));

        await press(select('Agent permissions'));
        const options = [...document.body.querySelectorAll('[role="option"]')];
        expect(options.map(option => option.querySelector('[slot="label"]')?.textContent)).toEqual([
            'Accept edits',
            'Smart approval',
            'Full access',
        ]);
        expect(options.map(option => option.querySelector('[slot="description"]')?.textContent)).toEqual([
            'Automatically allow supported edits. Other actions may require approval.',
            'Automatically allow routine actions. Ask for approval on risky ones.',
            'Automatically allow all actions without asking for your approval',
        ]);
        expect(options.every(option => option.querySelector('svg'))).toBe(true);
    });

    it('reports a previously saved provider override', async () => {
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
        await act(async () => {
            await store.command({ type: 'agent.update', id: 'cursor', permission: 'ask' });
            await store.refreshAgents();
        });
        await choosePreset('Agent permissions', 'Smart approval');
        await vi.waitFor(() => expect(select('Agent permissions').textContent).toBe('Smart approval'));

        expect(container.textContent).not.toContain('Not available in');
        expect(container.textContent).toContain('Saved provider permissions still apply to Cursor');
    });

    it('places Agent permissions inside New chats right after Autopilot and removes the separate Permissions section', async () => {
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
        await act(async () => undefined);

        const sections = [...container.querySelectorAll('section')];
        expect(sections.map(section => section.querySelector('h2')?.textContent)).not.toContain('Permissions');

        const newChats = sections.find(section => section.querySelector('h2')?.textContent === 'New chats')!;
        expect(newChats).toBeDefined();
        const text = newChats.textContent ?? '';
        const positions = ['Agent', 'Autopilot', 'Agent permissions', 'Title provider'].map(label =>
            text.indexOf(label)
        );
        expect(positions.every(pos => pos >= 0)).toBe(true);
        expect(positions).toEqual([...positions].sort((a, b) => a - b));
    });

    it('places sleep after all other sections', () => {
        const sections = [...container.querySelectorAll('section h2')].map(heading => heading.textContent);
        expect(sections.at(-1)).toBe('Sleep');
    });

    it('keeps the finished threads filter and removes the automatic chat sort setting', () => {
        expect(container.querySelector('[aria-label="Sort chats by"]')).toBeNull();
        expect(finished().checked).toBe(true);

        act(() => finished().click());
        expect(chatListPreferences.showFinishedThreads).toBe(false);
        expect(finished().checked).toBe(false);
    });

    it('offers all three options of the Agents list, in the order of the Display menu, with its wording', () => {
        const text = container.textContent!;
        const lines = [
            'Show completed threads',
            'Keeps finished delegated work in the chat list',
            'Show working summary',
            'Shows working agent counts under collapsed chats',
            'Show unused worktrees',
            'Shows worktrees without chats in the list',
        ];

        for (const line of lines) {
            expect(text).toContain(line);
            expect(text).not.toContain(`${line}.`);
        }
        expect(lines.map(line => text.indexOf(line))).toEqual(
            lines.map(line => text.indexOf(line)).sort((a, b) => a - b)
        );
        expect([finished().checked, workingSummary().checked, unusedWorktrees().checked]).toEqual([true, true, false]);
    });

    it('keeps Show working summary on this computer, off and on again', () => {
        act(() => workingSummary().click());

        expect(chatListPreferences.showWorkingSummary).toBe(false);
        expect(workingSummary().checked).toBe(false);
        expect(localStorage.getItem('clowdy:show-working-summary')).toBe('false');
        expect(new ChatListPreferences(window.localStorage).showWorkingSummary).toBe(false);
        // The other two are left as they were.
        expect([finished().checked, unusedWorktrees().checked]).toEqual([true, false]);

        act(() => workingSummary().click());

        expect(chatListPreferences.showWorkingSummary).toBe(true);
        expect(workingSummary().checked).toBe(true);
        expect(localStorage.getItem('clowdy:show-working-summary')).toBe('true');
    });

    it('keeps Show unused worktrees on this computer, on and off again', () => {
        act(() => unusedWorktrees().click());

        expect(chatListPreferences.showUnusedWorktrees).toBe(true);
        expect(unusedWorktrees().checked).toBe(true);
        expect(localStorage.getItem('clowdy:show-unused-worktrees')).toBe('true');
        expect(new ChatListPreferences(window.localStorage).showUnusedWorktrees).toBe(true);
        expect([finished().checked, workingSummary().checked]).toEqual([true, true]);

        act(() => unusedWorktrees().click());

        expect(chatListPreferences.showUnusedWorktrees).toBe(false);
        expect(unusedWorktrees().checked).toBe(false);
        expect(localStorage.getItem('clowdy:show-unused-worktrees')).toBe('false');
    });
});
