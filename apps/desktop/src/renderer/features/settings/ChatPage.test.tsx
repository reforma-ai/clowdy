// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { ChatListPreferences, chatListPreferences } from '../agents/chatListPreferences';
import { busyEnter } from '../chats/busyEnter';
import {
    ComposerBannerPreferences,
    composerBannerPreferences,
    SUMMARY_BLOCKS,
    type SummaryBlock,
} from '../chats/composerBannerPreferences';
import { newChatDefaults } from '../chats/newChatDefaults';
import { SummaryColumnPreferences, summaryColumnPreferences } from '../chats/summaryColumnPreferences';
import { swipeToReply } from '../chats/swipeReplyPreference';
import { named } from './accessibleName';
import { ChatPage } from './ChatPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The babel plugin that makes the app's components observers does not run under Vitest.
const Page = observer(ChatPage);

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
const SUMMARY_COLUMN = 'Show the summary beside the chat';
const summarySwitch = () => named<HTMLInputElement>(container, 'input', SUMMARY_COLUMN)!;
const finished = () => named<HTMLInputElement>(container, 'input', 'Show completed threads')!;
const expanding = () => named<HTMLInputElement>(container, 'input', 'Expand working threads')!;
const unusedWorktrees = () => named<HTMLInputElement>(container, 'input', 'Show unused worktrees')!;
const labels = (group: string) =>
    [...named(container, '[aria-labelledby]', group)!.querySelectorAll<HTMLElement>('[role="radio"]')].map(
        item => item.textContent
    );

function reset() {
    busyEnter.setMode('steer');
    for (const block of SUMMARY_BLOCKS) composerBannerPreferences.setVisibility(block, 'always');
    swipeToReply.setEnabled(true);
    summaryColumnPreferences.setEnabled(true);
    newChatDefaults.setEngine(undefined);
    newChatDefaults.setMode(undefined);
    chatListPreferences.setShowFinishedThreads(true);
    chatListPreferences.setExpandRunningAgents(true);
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

    it('leaves the worktree prefix to Source Control', () => {
        expect(named(container, 'input', 'Branch prefix')).toBeNull();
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

    it('has a Chat summary section after the status blocks with one switch for the column beside the chat, on by default', () => {
        const text = container.textContent!;

        expect(text).toContain('Chat summary');
        expect(text.indexOf('Above the composer')).toBeLessThan(text.indexOf('Chat summary'));
        expect(text.indexOf('Chat summary')).toBeLessThan(text.indexOf('Agents list'));
        expect(text).toContain(SUMMARY_COLUMN);
        expect(summarySwitch().checked).toBe(true);
        expect(summaryColumnPreferences.enabled).toBe(true);
    });

    it('says what the summary switch does in a line with no period after it', () => {
        const line =
            "Show the chat's folder, branch, changes and pull requests beside the chat when the side panel is closed";

        expect(container.textContent).toContain(line);
        expect(container.textContent).not.toContain(`${line}.`);
    });

    it('keeps the summary switch on this computer, off and on again, and the status blocks as they were', () => {
        act(() => summarySwitch().click());

        expect(summaryColumnPreferences.enabled).toBe(false);
        expect(summarySwitch().checked).toBe(false);
        expect(localStorage.getItem('clowdy:show-summary-column')).toBe('false');
        expect(new SummaryColumnPreferences(window.localStorage).enabled).toBe(false);
        expect(SUMMARY_BLOCKS.map(block => blockSelect(block)?.textContent)).toEqual(['Always', 'Always', 'Always']);

        act(() => summarySwitch().click());

        expect(summaryColumnPreferences.enabled).toBe(true);
        expect(summarySwitch().checked).toBe(true);
        expect(localStorage.getItem('clowdy:show-summary-column')).toBe('true');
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

    it("offers the app's agent and Autopilot of new chats, with no Default, Last used at first", () => {
        expect(labels('Agent')).toEqual(['Last used', 'Claude Code', 'Codex', 'Cursor']);
        expect(labels('Autopilot')).toEqual(['Last used', 'On', 'Off']);
        expect([checked('Agent'), checked('Autopilot')]).toEqual(['Last used', 'Last used']);
    });

    it("keeps the app's agent and Autopilot of new chats on this computer, and Last used clears each", () => {
        act(() => radio('Agent', 'Codex').click());
        act(() => radio('Autopilot', 'Off').click());

        expect([newChatDefaults.engine, newChatDefaults.mode]).toEqual(['codex', 'default']);
        expect([checked('Agent'), checked('Autopilot')]).toEqual(['Codex', 'Off']);

        act(() => radio('Agent', 'Last used').click());
        act(() => radio('Autopilot', 'Last used').click());

        expect([newChatDefaults.engine, newChatDefaults.mode]).toEqual([undefined, undefined]);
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
            'Expand working threads',
            'Shows ongoing delegated work under collapsed chats',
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
        expect([finished().checked, expanding().checked, unusedWorktrees().checked]).toEqual([true, true, false]);
    });

    it('keeps Expand working threads on this computer, off and on again', () => {
        act(() => expanding().click());

        expect(chatListPreferences.expandRunningAgents).toBe(false);
        expect(expanding().checked).toBe(false);
        expect(localStorage.getItem('clowdy:expand-running-agents')).toBe('false');
        expect(new ChatListPreferences(window.localStorage).expandRunningAgents).toBe(false);
        // The other two are left as they were.
        expect([finished().checked, unusedWorktrees().checked]).toEqual([true, false]);

        act(() => expanding().click());

        expect(chatListPreferences.expandRunningAgents).toBe(true);
        expect(expanding().checked).toBe(true);
        expect(localStorage.getItem('clowdy:expand-running-agents')).toBe('true');
    });

    it('keeps Show unused worktrees on this computer, on and off again', () => {
        act(() => unusedWorktrees().click());

        expect(chatListPreferences.showUnusedWorktrees).toBe(true);
        expect(unusedWorktrees().checked).toBe(true);
        expect(localStorage.getItem('clowdy:show-unused-worktrees')).toBe('true');
        expect(new ChatListPreferences(window.localStorage).showUnusedWorktrees).toBe(true);
        expect([finished().checked, expanding().checked]).toEqual([true, true]);

        act(() => unusedWorktrees().click());

        expect(chatListPreferences.showUnusedWorktrees).toBe(false);
        expect(unusedWorktrees().checked).toBe(false);
        expect(localStorage.getItem('clowdy:show-unused-worktrees')).toBe('false');
    });
});
