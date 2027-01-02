import { describe, expect, it } from 'vitest';

import { buildDynamicSettingsEntries, type SettingsSearchPageMeta, searchSettings } from './settingsSearchIndex';

const SAMPLE_PAGES: readonly SettingsSearchPageMeta[] = [
    { id: 'appearance', label: 'Appearance', group: 'General' },
    { id: 'chat', label: 'Chat', group: 'General' },
    { id: 'source-control', label: 'Source Control', group: 'General' },
    { id: 'shortcuts', label: 'Shortcuts', group: 'General' },
    { id: 'projects', label: 'Spaces', group: 'Workspace' },
    { id: 'providers', label: 'Providers', group: 'Agents' },
];

describe('settingsSearchIndex', () => {
    it('returns empty results for blank queries', () => {
        expect(searchSettings('   ', SAMPLE_PAGES)).toEqual([]);
    });

    it('finds settings across pages with parent page subtitles and ranks label matches first', () => {
        const sleepResults = searchSettings('sleep', [
            ...SAMPLE_PAGES,
            { id: 'machines', label: 'Devices', group: 'Workspace' },
        ]);

        expect(sleepResults[0]).toMatchObject({
            id: 'machines.sleep-mode',
            label: 'Sleep mode',
            subtitle: 'Devices',
            pageId: 'machines',
            targetId: 'machines.sleep-mode',
        });

        const themeResults = searchSettings('color theme', SAMPLE_PAGES);
        expect(themeResults[0]).toMatchObject({
            id: 'appearance.color-theme',
            label: 'Color theme',
            subtitle: 'Appearance',
            pageId: 'appearance',
            targetId: 'appearance.color-theme',
        });
    });

    it('filters out settings whose page is not in visiblePages', () => {
        const results = searchSettings('accessibility', SAMPLE_PAGES);
        expect(results.some(item => item.pageId === 'security')).toBe(false);
    });

    it('only links to mascot colors when the color row is visible', () => {
        const targets = (mascotHidden: boolean) =>
            searchSettings('mascot color', SAMPLE_PAGES, [], { mascotHidden }).map(result => result.targetId);

        expect(targets(false)).toContain('appearance.mascot-color');
        expect(targets(true)).toEqual(['appearance.mascot']);
    });

    it('includes dynamic shortcuts, provider agents, and spaces', () => {
        const dynamic = buildDynamicSettingsEntries({
            agents: [
                {
                    id: 'claude',
                    name: 'Claude Code',
                    custom: false,
                    enabled: true,
                    status: 'ready',
                    launch: 'claude',
                },
            ],
            spaces: [{ id: 'prj_1', name: 'Design System' }],
        });

        const providerMatch = searchSettings('claude', SAMPLE_PAGES, dynamic);
        expect(providerMatch.some(item => item.pageId === 'providers' && item.targetId === 'provider.claude')).toBe(
            true
        );

        const spaceMatch = searchSettings('design system', SAMPLE_PAGES, dynamic);
        expect(spaceMatch[0]).toMatchObject({
            pageId: 'projects',
            label: 'Design System',
            subtitle: 'Spaces',
            stack: [{ id: 'prj_1', label: 'Design System' }],
        });

        const shortcutMatch = searchSettings('settings', SAMPLE_PAGES, dynamic);
        expect(shortcutMatch.some(item => item.pageId === 'shortcuts')).toBe(true);
    });

    it('filters conditional rows by context and indexes account sessions stack and delegation limits', () => {
        const allPages: readonly SettingsSearchPageMeta[] = [
            ...SAMPLE_PAGES,
            { id: 'machines', label: 'Devices', group: 'Workspace' },
            { id: 'account', label: 'Account', group: 'Cloud' },
            { id: 'delegation', label: 'Delegation', group: 'Agents' },
            { id: 'memory', label: 'Memory', group: 'Agents' },
            { id: 'about', label: 'About', group: 'Clowdy' },
        ];

        const cloudOnlyResults = searchSettings('this device', allPages, [], { cloudOnly: true });
        expect(cloudOnlyResults.some(item => item.id === 'machines.this-device')).toBe(false);

        const releaseDisabled = searchSettings('release channel', allPages, [], { hasReleaseChannel: false });
        expect(releaseDisabled.some(item => item.id === 'about.release-channel')).toBe(false);

        const sessions = searchSettings('active sessions', allPages);
        expect(sessions[0]).toMatchObject({
            id: 'account.sessions',
            pageId: 'account',
            targetId: 'account.sessions',
            stack: [{ id: 'sessions', label: 'Active sessions' }],
        });

        const threads = searchSettings('active threads', allPages);
        expect(threads.some(item => item.id === 'delegation.maxActiveThreads')).toBe(true);

        const parallelRuns = searchSettings('parallel runs', allPages);
        expect(parallelRuns.map(item => item.id)).toEqual(
            expect.arrayContaining(['delegation.maxRuns', 'delegation.maxRunsPerProvider'])
        );

        // The web version has devices to keep awake and databases to compact too.
        const awake = searchSettings('awake', allPages, [], { cloudOnly: true });
        expect(awake.some(item => item.id === 'machines.sleep-mode')).toBe(true);

        const workPlace = searchSettings('devices in this app', allPages, [], { hasWorkPlace: true });
        expect(workPlace.some(item => item.id === 'machines.work-place')).toBe(true);
        const noWorkPlace = searchSettings('devices in this app', allPages, [], { hasWorkPlace: false });
        expect(noWorkPlace.some(item => item.id === 'machines.work-place')).toBe(false);
    });

    it('finds Agent mode by its label and indexes options inside selects', () => {
        const allPages: readonly SettingsSearchPageMeta[] = [
            ...SAMPLE_PAGES,
            { id: 'machines', label: 'Devices', group: 'Workspace' },
        ];

        const agentMode = searchSettings('Agent mode', allPages);
        expect(agentMode[0]).toMatchObject({
            id: 'chat.default-mode',
            label: 'Agent mode',
            subtitle: 'Chat',
            pageId: 'chat',
            targetId: 'chat.default-mode',
        });

        const copilot = searchSettings('Copilot', allPages);
        expect(copilot[0]).toMatchObject({
            id: 'chat.default-mode',
            label: 'Agent mode',
            subtitle: 'Chat: Copilot',
            pageId: 'chat',
            targetId: 'chat.default-mode',
        });

        const sleepOption = searchSettings('always keep awake', allPages);
        expect(sleepOption[0]).toMatchObject({
            id: 'machines.sleep-mode',
            label: 'Sleep mode',
            subtitle: 'Devices: Always keep awake',
        });

        const dynamic = buildDynamicSettingsEntries({
            agents: [
                {
                    id: 'claude',
                    name: 'Claude Code',
                    custom: false,
                    enabled: true,
                    status: 'ready',
                    launch: 'claude',
                },
            ],
        });
        const claude = searchSettings('Claude Code', allPages, dynamic);
        expect(claude.filter(item => item.id === 'chat.default-agent')).toHaveLength(1);
        expect(claude.find(item => item.id === 'chat.default-agent')).toMatchObject({
            label: 'Agent',
            subtitle: 'Chat: Claude Code',
            targetId: 'chat.default-agent',
        });

        const workProgress = searchSettings('show work progress', allPages);
        expect(workProgress[0]).toMatchObject({
            id: 'chat.agents-list.progress',
            targetId: 'chat.agents-list.progress',
            pageId: 'chat',
        });

        const closePanel = searchSettings('close panel', allPages);
        expect(closePanel[0]).toMatchObject({
            id: 'appearance.close-panel-with-last-tab',
            targetId: 'appearance.close-panel-with-last-tab',
            pageId: 'appearance',
        });

        const briefback = searchSettings('briefback', [
            ...allPages,
            { id: 'skills', label: 'Skills', group: 'Agents' },
        ]);
        expect(briefback).toEqual([]);
    });
});
