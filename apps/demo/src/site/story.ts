/**
 * The texts of the website, section by section, each with the states of the demo it talks about. It is a draft of the page that will change the demo as the
 * visitor scrolls: for now the sample page shows one section at a time. The notes on every state are in `.clowdy/work/website-story/plan.md`.
 */

import type { DemoView } from '../embed/messages';

export interface Scene extends DemoView {
    chat: string;
}

export interface Beat {
    label: string;
    /** What the demo shows. Without it the state is not in the demo yet. */
    scene?: Scene;
}

export interface Section {
    id: string;
    /** The short name, for the list of sections. */
    name: string;
    title: string;
    text: string;
    /** In the order of the scroll. The first one opens with the section. */
    beats: Beat[];
}

export const STORY: Section[] = [
    {
        id: 'agents',
        name: 'Your agents',
        title: 'All your agents in one window',
        text: 'Claude Code, Codex, Grok, OpenCode and others work side by side, on the subscriptions you already pay for. You see how much is left on each, and a new chat can start with the agent that has the most.',
        beats: [
            { label: 'Everyone at work', scene: { chat: 'cht_launch' } },
            { label: 'Where the tokens go', scene: { chat: 'cht_launch', settings: 'usage' } },
        ],
    },
    {
        id: 'team',
        name: 'A team',
        title: 'Give one agent the goal. It brings a team',
        text: 'The lead splits the work into tasks, hands each one to an agent that fits and checks what comes back. Every teammate has a chat of its own, so you can read along or step in.',
        beats: [
            { label: 'The lead and its team', scene: { chat: 'cht_launch' } },
            { label: 'A teammate’s own chat', scene: { chat: 'cht_tiles' } },
            { label: 'The board they share', scene: { chat: 'cht_launch', panel: 'tasks' } },
        ],
    },
    {
        id: 'decisions',
        name: 'Decisions',
        title: 'They ask before they guess',
        text: 'When the choice is yours, the agent shows the options and waits. You try working mockups instead of reading about them, and an answer can be a chart or a calculator.',
        beats: [
            { label: 'Pick a layout', scene: { chat: 'cht_pricing' } },
            { label: 'Play with the numbers', scene: { chat: 'cht_revenue' } },
            { label: 'Try a new checkout', scene: { chat: 'cht_checkout' } },
        ],
    },
    {
        id: 'parallel',
        name: 'In parallel',
        title: 'Ten tasks at once, nobody in the way',
        text: 'A task can have its own copy of the project. Agents do not overwrite each other, your files stay as you left them, and you can read every changed line before it is merged.',
        beats: [
            { label: 'Work in its own copy', scene: { chat: 'cht_dark' } },
            { label: 'Every changed line', scene: { chat: 'cht_views', panel: 'changes' } },
            { label: 'A whole branch at a glance' },
        ],
    },
    {
        id: 'tools',
        name: 'Tools',
        title: 'See the result without leaving the chat',
        text: 'Files, a terminal and a browser open next to the conversation. The agent uses the browser too: it opens the page, checks its own fix and shows you before and after.',
        beats: [
            { label: 'Before and after a fix', scene: { chat: 'cht_cart' } },
            { label: 'Files', scene: { chat: 'cht_views', panel: 'files' } },
            { label: 'Terminal', scene: { chat: 'cht_views', panel: 'terminal' } },
        ],
    },
    {
        id: 'shipping',
        name: 'Shipping',
        title: 'From a branch to production',
        text: 'The agent opens the pull request, follows the checks and fixes what fails. You decide how far it goes on its own: up to your review, or all the way to the deploy.',
        beats: [
            { label: 'Checks are running', scene: { chat: 'cht_sso' } },
            { label: 'A test has failed', scene: { chat: 'cht_cache' } },
            { label: 'A release goes out', scene: { chat: 'cht_release' } },
            { label: 'How far it may go' },
        ],
    },
    {
        id: 'memory',
        name: 'Memory',
        title: 'Tell one agent, and they all know',
        text: 'Your preferences and the decisions of a project are in one memory that every agent reads. Move a chat from Claude to Codex halfway, and it goes on with everything said before.',
        beats: [
            { label: 'What they remember' },
            { label: 'Another agent, same chat' },
            { label: 'Skills for every agent' },
        ],
    },
    {
        id: 'anywhere',
        name: 'Anywhere',
        title: 'Close the laptop. They keep going',
        text: 'Run agents on your own server or another computer, and come back to the same chat from any of them. When a command needs your permission, it waits for you.',
        beats: [
            { label: 'A test that runs all night', scene: { chat: 'cht_load' } },
            { label: 'It asks first', scene: { chat: 'cht_postgres' } },
            { label: 'Your devices', scene: { chat: 'cht_load', settings: 'machines' } },
            { label: 'From your phone' },
        ],
    },
    {
        id: 'yours',
        name: 'Yours',
        title: 'Free, open source, no tracking',
        text: 'Your agents talk to their providers directly, with your own accounts. Clowdy collects no analytics, and its code is on GitHub for anyone to read.',
        beats: [{ label: 'Make it look yours', scene: { chat: 'cht_launch', settings: 'appearance' } }],
    },
];
