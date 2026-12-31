import { describe, expect, it } from 'vitest';

import {
    INFO_PANEL_BLOCKS,
    INFO_PANEL_GROUPS,
    INFO_PANEL_SECTIONS,
    InfoPanelPreferences,
} from './infoPanelPreferences';

import type { KeyValueStorage } from '../../stores/storage';

function memory(initial: Record<string, string> = {}): KeyValueStorage {
    const data = new Map(Object.entries(initial));
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

describe('info panel preferences', () => {
    it('shows default sections and hides Last run in the default order when storage is empty', () => {
        const preferences = new InfoPanelPreferences(memory());
        expect(preferences.order).toEqual([...INFO_PANEL_BLOCKS]);
        expect(preferences.isShown('lastRun')).toBe(false);
        expect(
            INFO_PANEL_SECTIONS.filter(section => section !== 'lastRun').every(section => preferences.isShown(section))
        ).toBe(true);
        expect(INFO_PANEL_GROUPS.every(group => !preferences.isCollapsed(group))).toBe(true);
        expect(preferences.showTaskOutputs).toBe(true);
    });

    it('normalizes partial or damaged order and visibility records', () => {
        const preferences = new InfoPanelPreferences(
            memory({
                'clowdy:info-panel-order': JSON.stringify(['agents', 'workspace', 'unknown', 'tasks', 'agents']),
                'clowdy:info-panel-visible': JSON.stringify({
                    workspace: false,
                    context: 'nope',
                    commands: false,
                }),
                'clowdy:info-panel-collapsed': JSON.stringify({
                    changes: true,
                    commits: 'nope',
                    unknown: true,
                }),
            })
        );

        expect(preferences.order).toEqual([
            'agents',
            'tasks',
            'changes',
            'commands',
            'workProgress',
            'outputs',
            'commits',
            'changedFiles',
            'lastRun',
        ]);
        expect(preferences.isShown('commands')).toBe(false);
        expect(preferences.isShown('lastRun')).toBe(false);
        expect(preferences.isShown('context')).toBe(true);
        expect(preferences.isShown('tasks')).toBe(true);
        expect(preferences.isCollapsed('changes')).toBe(true);
        expect(preferences.isCollapsed('commits')).toBe(false);
    });

    it('keeps the previous position and visibility when splitting the old Changed files section', () => {
        const storage = memory({
            'clowdy:info-panel-order': JSON.stringify(['agents', 'changedFiles', 'tasks']),
            'clowdy:info-panel-visible': JSON.stringify({ changedFiles: false }),
        });
        const preferences = new InfoPanelPreferences(storage);
        expect(preferences.order.slice(0, 4)).toEqual(['agents', 'commits', 'changedFiles', 'tasks']);
        expect(preferences.isShown('commits')).toBe(false);
        expect(preferences.isShown('changedFiles')).toBe(false);

        preferences.setShown('commits', true);
        preferences.setOrder(['agents', 'changedFiles', 'tasks', 'commits']);
        const restored = new InfoPanelPreferences(storage);
        expect(restored.order.slice(0, 4)).toEqual(['agents', 'changedFiles', 'tasks', 'commits']);
        expect(restored.isShown('commits')).toBe(true);
        expect(restored.isShown('changedFiles')).toBe(false);
    });

    it('persists reordering, visibility toggles, and reset across reloads', () => {
        const storage = memory();
        const preferences = new InfoPanelPreferences(storage);
        preferences.setOrder(['tasks', 'workProgress', 'agents']);
        preferences.setShown('commands', false);
        preferences.setShown('context', false);
        preferences.toggleCollapsed('changedFiles');
        preferences.setShowTaskOutputs(false);

        const restored = new InfoPanelPreferences(storage);
        expect(restored.order.slice(0, 3)).toEqual(['tasks', 'workProgress', 'agents']);
        expect(restored.isShown('commands')).toBe(false);
        expect(restored.isShown('context')).toBe(false);
        expect(restored.isShown('tasks')).toBe(true);
        expect(restored.isCollapsed('changedFiles')).toBe(true);
        expect(restored.showTaskOutputs).toBe(false);

        restored.reset();
        expect(restored.order).toEqual([...INFO_PANEL_BLOCKS]);
        expect(restored.isShown('lastRun')).toBe(false);
        expect(
            INFO_PANEL_SECTIONS.filter(section => section !== 'lastRun').every(section => restored.isShown(section))
        ).toBe(true);
        expect(INFO_PANEL_GROUPS.every(group => !restored.isCollapsed(group))).toBe(true);
        expect(new InfoPanelPreferences(storage).showTaskOutputs).toBe(true);
    });

    it('continues updating in memory if storage throws', () => {
        const blocked = new InfoPanelPreferences({
            getItem: () => {
                throw Error('blocked');
            },
            setItem: () => {
                throw Error('blocked');
            },
        });
        expect(() => blocked.setOrder(['commands', 'tasks'])).not.toThrow();
        expect(() => blocked.setShown('lastRun', false)).not.toThrow();
        expect(blocked.order.slice(0, 2)).toEqual(['commands', 'tasks']);
        expect(blocked.isShown('lastRun')).toBe(false);
    });
});
