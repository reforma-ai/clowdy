// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { observable, runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETTINGS_COMMAND, SETTINGS_KEYS } from '../features/settings/commands';
import { sideChatsOf } from '../features/sideChats/sideChatsStore';
import { SIDE_PANEL_EXPAND_KEYS, SIDE_PANEL_KEYS, sidePanelTabKeys } from '../features/sidePanel';
import { registerCloseTarget } from '../features/sidePanel/closeTarget';
import { installDispatcher } from '../hotkeys/dispatcher';
import { commandHint } from '../hotkeys/react';
import { commandPresses, createRegistry, type HotkeyRegistry } from '../hotkeys/registry';
import { UiStore } from '../stores';
import { findCommands } from './findCommands';
import { PROJECT_SLOTS, projectSwitchCommand, projectSwitchKeys } from './projectSwitch';
import { ADD_SPACE_COMMAND, NEW_CHAT_COMMAND, type ShellCommandsRoot, shellCommands } from './shellCommands';

let registry: HotkeyRegistry;
let uninstall: () => void;
let ui: UiStore;
let browserOn = true;
/** Whether the window shows a project: what the real root works out from its phase, Settings and the selected project. */
let screen: { shown: boolean };
/** How far the window has loaded, as the real root's `phase` says. */
let loading: { phase: ShellCommandsRoot['phase'] };
let root: ShellCommandsRoot;
let selected: string[];
let history: ShellCommandsRoot['history'] & { canGoBack: boolean; canGoForward: boolean; canSwitchChat: boolean };

const press = (init: KeyboardEventInit & { key: string }, target: EventTarget = document.body) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });

    target.dispatchEvent(event);

    return event;
};

beforeEach(() => {
    registry = createRegistry('darwin');
    selected = [];
    browserOn = true;
    ui = new UiStore(undefined, undefined, undefined, () => browserOn);
    // A stand-in for the real history, which has its own tests: only what the commands read and call.
    history = observable(
        {
            canGoBack: false,
            canGoForward: false,
            canSwitchChat: false,
            back: vi.fn(),
            forward: vi.fn(),
            switchChat: vi.fn(),
        },
        { back: false, forward: false, switchChat: false }
    );
    // `ui` and `history` stay out of the observable: they are stores of their own, like on the real `RootStore`.
    screen = observable({ shown: true });
    loading = observable({ phase: 'ready' as ShellCommandsRoot['phase'] });
    root = observable(
        {
            get phase() {
                return loading.phase;
            },
            projects: [
                { id: 'prj_personal', personal: true },
                { id: 'prj_a', personal: false },
                { id: 'prj_b', personal: false },
            ] as ShellCommandsRoot['projects'],
            activePlaceBinding: () => undefined,
            requestedDaemonId: (id?: string) => {
                const selected = ui.forProject(id ?? 'p');
                return selected.checkout?.daemonId ?? selected.draftDaemonId ?? undefined;
            },
            selectedProject: undefined,
            backendOnlySelected: false,
            selectedProjectId: 'p' as string | null,
            selectProject: (projectId: string) => void selected.push(projectId),
            get selectedProjectUi() {
                return this.selectedProjectId ? ui.forProject(this.selectedProjectId) : undefined;
            },
            get showsProjectScreen() {
                return screen.shown;
            },
            ui,
            history,
        },
        { ui: false, history: false }
    );

    for (const command of shellCommands(root)) registry.defineCommand({ ...command, scope: 'app' });

    uninstall = installDispatcher(registry);
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);
    uninstall();
    vi.restoreAllMocks();
});

describe('the keys that went with the sections', () => {
    it('has no G chord: Tasks is a tab of the side panel with Cmd+4, and there is one screen to go to', () => {
        const event = press({ key: 'g' });

        expect(registry.pending).toBeNull();
        expect(event.defaultPrevented).toBe(false);

        press({ key: 't' });
        press({ key: 'a' });

        expect(ui.forProject('p').sidePanelOpen).toBe(false);
    });
});

describe('recent chat shortcut', () => {
    it('switches from a text field when a previous chat is available', () => {
        history.canSwitchChat = true;
        const input = document.body.appendChild(document.createElement('textarea'));
        const event = press({ key: 'Tab', code: 'Tab', ctrlKey: true }, input);

        expect(event.defaultPrevented).toBe(true);
        expect(history.switchChat).toHaveBeenCalledOnce();
        input.remove();
    });

    it('leaves the key alone when there is no previous chat', () => {
        const event = press({ key: 'Tab', code: 'Tab', ctrlKey: true });

        expect(event.defaultPrevented).toBe(false);
        expect(history.switchChat).not.toHaveBeenCalled();
    });

    it('switches on Windows from a text field', () => {
        uninstall();
        registry = createRegistry('win32');
        for (const command of shellCommands(root)) registry.defineCommand({ ...command, scope: 'app' });
        uninstall = installDispatcher(registry);
        history.canSwitchChat = true;
        const input = document.body.appendChild(document.createElement('textarea'));
        const event = press({ key: 'Tab', code: 'Tab', ctrlKey: true }, input);

        expect(event.defaultPrevented).toBe(true);
        expect(history.switchChat).toHaveBeenCalledOnce();
        input.remove();
    });

    it('leaves the key to an open dialog', () => {
        history.canSwitchChat = true;
        const dialog = document.body.appendChild(document.createElement('div'));
        dialog.setAttribute('role', 'dialog');
        const event = press({ key: 'Tab', code: 'Tab', ctrlKey: true }, dialog);

        expect(event.defaultPrevented).toBe(false);
        expect(history.switchChat).not.toHaveBeenCalled();
        dialog.remove();
    });
});

describe('the project keys', () => {
    /** Cmd+Option+digit as a Mac types it: Option turns the key into a symbol, so only the physical key names the digit. */
    const pressSlot = (slot: number, target?: EventTarget) =>
        press({ key: '¡', code: `Digit${slot}`, metaKey: true, altKey: true }, target);

    it('opens the personal space on Cmd+Option+0 and the projects in the order of the menu on Cmd+Option+1 and 2', () => {
        pressSlot(0);
        pressSlot(1);
        pressSlot(2);

        expect(selected).toEqual(['prj_personal', 'prj_a', 'prj_b']);
    });

    it('does nothing for a slot no project is on, and leaves the key to the page', () => {
        const event = pressSlot(3);

        expect(selected).toEqual([]);
        expect(event.defaultPrevented).toBe(false);
        expect(commandHint(projectSwitchCommand(3), registry)).toBeUndefined();
        expect(commandHint(projectSwitchCommand(2), registry)).toEqual([['alt', 'meta', '2']]);
    });

    it('leaves Settings, as opening a project from its list does', () => {
        ui.openSettings('providers');
        pressSlot(1);

        expect(selected).toEqual(['prj_a']);
        expect(ui.settingsOpen).toBe(false);
    });

    describe('over a window', () => {
        const overlay = (extra = '') => {
            const element = document.body.appendChild(document.createElement('div'));

            element.setAttribute('data-modal-overlay', '');
            element.innerHTML = extra;

            return element;
        };

        afterEach(() => {
            document.body.innerHTML = '';
        });

        it('runs over Settings alone, and leaves it', () => {
            ui.openSettings('projects');
            overlay();
            pressSlot(1);

            expect(selected).toEqual(['prj_a']);
            expect(ui.settingsOpen).toBe(false);
        });

        it('does not run over a window that is not Settings', () => {
            overlay();
            pressSlot(1);

            expect(selected).toEqual([]);
        });

        it('does not run over a confirmation or a menu in front of Settings', () => {
            ui.openSettings('projects');
            overlay();
            overlay();
            pressSlot(1);

            expect(selected).toEqual([]);

            document.body.innerHTML = '';
            overlay('<div data-modal-clickout-layer></div>');
            pressSlot(1);

            expect(selected).toEqual([]);
            expect(ui.settingsOpen).toBe(true);
        });
    });

    it('works from a text field too', () => {
        const input = document.body.appendChild(document.createElement('input'));

        input.focus();
        pressSlot(2, input);

        expect(selected).toEqual(['prj_b']);
    });

    it('follows the order of the projects as it changes', () => {
        runInAction(() => {
            root.projects = [root.projects[0], root.projects[2], root.projects[1]];
        });
        pressSlot(1);

        expect(selected).toEqual(['prj_b']);
    });

    it('is Ctrl+Alt+digit off a Mac', () => {
        expect(commandPresses({ keys: projectSwitchKeys(4) }, 'win32')).toEqual([['ctrl', 'alt', '4']]);
        expect(commandPresses({ keys: projectSwitchKeys(4) }, 'darwin')).toEqual([['alt', 'meta', '4']]);
    });
});

describe('help.open', () => {
    const shown = () => [ui.settingsOpen, ui.settingsPage];

    it('opens Settings on the Shortcuts page on ?, which is Shift+/ on a US keyboard', () => {
        press({ key: '?', shiftKey: true });

        expect(shown()).toEqual([true, 'shortcuts']);
    });

    it('opens it on Cmd+/ too, and from another page of Settings', () => {
        ui.openSettings('providers');

        press({ key: '/', metaKey: true });

        expect(shown()).toEqual([true, 'shortcuts']);
    });

    it('opens it on Cmd+? too, which is Cmd+Shift+/ on a US keyboard: Shift turns the key into "?", so `$mod+/` alone does not match it', () => {
        const event = press({ key: '?', code: 'Slash', metaKey: true, shiftKey: true });

        expect(shown()).toEqual([true, 'shortcuts']);
        expect(event.defaultPrevented).toBe(true);
    });

    it('does not open on Ctrl+/ on macOS, or on a bare slash', () => {
        press({ key: '/', ctrlKey: true });
        press({ key: '/' });

        expect(ui.settingsOpen).toBe(false);
    });

    it('stays shut while a text field has focus, so the field can take a ?', () => {
        const input = document.createElement('input');

        document.body.append(input);

        try {
            const event = press({ key: '?', shiftKey: true }, input);

            expect(ui.settingsOpen).toBe(false);
            expect(event.defaultPrevented).toBe(false);
        } finally {
            input.remove();
        }
    });

    it('stays shut until the window has loaded, because Settings shows over nothing before then', () => {
        runInAction(() => {
            loading.phase = 'unreachable';
        });

        const event = press({ key: '?', shiftKey: true });

        expect(ui.settingsOpen).toBe(false);
        expect(event.defaultPrevented).toBe(false);
    });
});

describe('settings.open', () => {
    it('opens Settings on Cmd+, on the page it was left on, from a text field too', () => {
        const event = press({ key: ',', code: 'Comma', metaKey: true });

        expect([ui.settingsOpen, ui.settingsPage]).toEqual([true, 'appearance']);
        expect(event.defaultPrevented).toBe(true);

        ui.closeSettings();
        ui.showSettingsPage('skills');

        const input = document.createElement('input');

        document.body.append(input);

        try {
            press({ key: ',', code: 'Comma', metaKey: true }, input);

            expect([ui.settingsOpen, ui.settingsPage]).toEqual([true, 'skills']);
        } finally {
            input.remove();
        }
    });

    it('does not open on Ctrl+, on macOS, or on a bare comma, and stays shut until the window has loaded', () => {
        press({ key: ',', code: 'Comma', ctrlKey: true });
        press({ key: ',', code: 'Comma' });

        expect(ui.settingsOpen).toBe(false);

        runInAction(() => {
            loading.phase = 'unreachable';
        });

        const event = press({ key: ',', code: 'Comma', metaKey: true });

        expect(ui.settingsOpen).toBe(false);
        expect(event.defaultPrevented).toBe(false);
    });

    it('waits while a window is open over the page, as every command does, so Settings is shut with Esc', () => {
        const overlay = document.createElement('div');

        overlay.setAttribute('data-modal-overlay', '');
        document.body.append(overlay);

        try {
            press({ key: ',', code: 'Comma', metaKey: true });

            expect(ui.settingsOpen).toBe(false);
        } finally {
            overlay.remove();
        }
    });

    it('has Cmd+, on a Mac and Ctrl+, elsewhere, and shows it as the hint of the Settings item', () => {
        expect(commandPresses({ keys: SETTINGS_KEYS }, 'darwin')).toEqual([['meta', ',']]);
        expect(commandPresses({ keys: SETTINGS_KEYS }, 'win32')).toEqual([['ctrl', ',']]);
        expect(commandHint(SETTINGS_COMMAND, registry)).toEqual([['meta', ',']]);
    });
});

describe('back and forward', () => {
    const setHistory = (canGoBack: boolean, canGoForward: boolean) =>
        runInAction(() => {
            history.canGoBack = canGoBack;
            history.canGoForward = canGoForward;
        });

    it('go back on Cmd+[ and forward on Cmd+], when there is somewhere to go', () => {
        setHistory(true, true);

        const back = press({ key: '[', code: 'BracketLeft', metaKey: true });
        const forward = press({ key: ']', code: 'BracketRight', metaKey: true });

        expect(history.back).toHaveBeenCalledTimes(1);
        expect(history.forward).toHaveBeenCalledTimes(1);
        expect(back.defaultPrevented).toBe(true);
        expect(forward.defaultPrevented).toBe(true);
    });

    it('go by the physical bracket keys, so a layout that types letters there works too', () => {
        setHistory(true, true);

        // The Russian layout: the key at `[` types "х", and its event names no bracket.
        press({ key: 'х', code: 'BracketLeft', metaKey: true });
        press({ key: 'ъ', code: 'BracketRight', metaKey: true });

        expect(history.back).toHaveBeenCalledTimes(1);
        expect(history.forward).toHaveBeenCalledTimes(1);
    });

    it('are off at the ends of the history, and leave the key to the page', () => {
        setHistory(false, false);

        const back = press({ key: '[', code: 'BracketLeft', metaKey: true });
        const forward = press({ key: ']', code: 'BracketRight', metaKey: true });

        expect(history.back).not.toHaveBeenCalled();
        expect(history.forward).not.toHaveBeenCalled();
        expect(back.defaultPrevented).toBe(false);
        expect(forward.defaultPrevented).toBe(false);

        setHistory(false, true);
        press({ key: '[', code: 'BracketLeft', metaKey: true });
        press({ key: ']', code: 'BracketRight', metaKey: true });

        expect(history.back).not.toHaveBeenCalled();
        expect(history.forward).toHaveBeenCalledTimes(1);
    });

    it('show their keys as hints only while they can run', () => {
        expect(commandHint('nav.back', registry)).toBeUndefined();
        expect(commandHint('nav.forward', registry)).toBeUndefined();

        setHistory(true, false);

        expect(commandHint('nav.back', registry)).toEqual([['meta', '[']]);
        expect(commandHint('nav.forward', registry)).toBeUndefined();

        setHistory(true, true);

        expect(commandHint('nav.forward', registry)).toEqual([['meta', ']']]);
    });

    it('leave Cmd+[ to a text field, where it outdents', () => {
        setHistory(true, true);

        const input = document.createElement('input');

        document.body.append(input);

        try {
            const event = press({ key: '[', code: 'BracketLeft', metaKey: true }, input);

            expect(history.back).not.toHaveBeenCalled();
            expect(event.defaultPrevented).toBe(false);
        } finally {
            input.remove();
        }
    });

    it('need Cmd on macOS, not Ctrl', () => {
        setHistory(true, true);
        press({ key: '[', code: 'BracketLeft', ctrlKey: true });
        press({ key: '[', code: 'BracketLeft' });

        expect(history.back).not.toHaveBeenCalled();
    });
});

describe('the keymap', () => {
    it('toggles the floating side chats with the shortcut', () => {
        const sideChats = sideChatsOf('p');
        if (sideChats.visible) sideChats.toggle();
        if (sideChats.docked) sideChats.setDocked(false);
        if (sideChats.visible) sideChats.toggle();

        press({ key: 'E', code: 'KeyE', metaKey: true, shiftKey: true });
        expect(sideChats.visible).toBe(true);
        press({ key: 'E', code: 'KeyE', metaKey: true, shiftKey: true });
        expect(sideChats.visible).toBe(false);
    });

    it('has no key conflicts and unique ids', () => {
        const probe = createRegistry('win32');

        for (const command of shellCommands(root)) probe.defineCommand({ ...command, scope: 'app' });

        for (const command of findCommands({ open() {}, next() {}, previous() {} }))
            probe.defineCommand({ ...command, scope: 'app' });

        expect(() => probe.assertNoConflicts()).not.toThrow();
        expect(probe.entries.map(({ command }) => command.id)).toEqual([
            'help.open',
            'settings.open',
            'chats.new',
            'spaces.add',
            'shell.close',
            'browser.reopen',
            'sideChats.toggle',
            'sidePanel.toggle',
            'sidePanel.expand',
            'sidePanel.terminal',
            'sidePanel.tab.info',
            'sidePanel.tab.files',
            'sidePanel.tab.changes',
            'sidePanel.tab.terminal',
            'sidePanel.tab.tasks',
            'sidePanel.tab.browser',
            ...Array.from({ length: PROJECT_SLOTS }, (_, slot) => projectSwitchCommand(slot)),
            'chats.switchRecent',
            'nav.back',
            'nav.forward',
            'find.open',
            'find.next',
            'find.previous',
        ]);
    });
});

describe('new chat', () => {
    it('shows the new-chat page of the Agents section on Cmd+N', () => {
        const event = press({ key: 'n', code: 'KeyN', metaKey: true });
        expect(ui.forProject('p').draft).toBe(true);
        expect(event.defaultPrevented).toBe(true);
    });

    it('leaves a chat that is open, and Settings', () => {
        ui.forProject('p').openChat('c-1');
        ui.openSettings('providers');

        press({ key: 'n', code: 'KeyN', metaKey: true });

        expect(ui.settingsOpen).toBe(false);
        expect(ui.forProject('p').draft).toBe(true);
        expect(ui.forProject('p').chatId).toBe('c-1');
    });

    it.each(['connected', 'offline'] as const)('keeps Cmd+N on the active device when it is %s', status => {
        Object.defineProperty(root, 'activePlaceBinding', {
            value: () => ({ daemonId: 'device-2', isLocal: false, status }),
            configurable: true,
        });
        ui.forProject('p').openChat('device-chat');

        press({ key: 'n', code: 'KeyN', metaKey: true });

        expect({ draft: ui.forProject('p').draft, daemonId: ui.forProject('p').draftDaemonId }).toEqual({
            draft: true,
            daemonId: 'device-2',
        });
    });

    it('pins Cmd+N to an unknown device instead of using the selected local project', () => {
        Object.defineProperty(root, 'requestedDaemonId', { value: () => 'missing-device' });
        ui.forProject('p').openChat('missing-device-chat');
        press({ key: 'n', code: 'KeyN', metaKey: true });
        expect(ui.forProject('p').draftDaemonId).toBe('missing-device');
    });

    it('offers reopening browser tabs for a Space on another device', () => {
        Object.defineProperty(root, 'hasActivePlace', { value: true });
        Object.defineProperty(root, 'backendOnlySelected', { value: true });
        Object.defineProperty(root, 'selectedProject', { value: { backendOnly: true } });
        const command = shellCommands(root).find(command => command.id === 'browser.reopen')!;
        expect(command.when?.()).toBe(true);
    });

    it('works on the Russian layout, where the key at N types "т"', () => {
        press({ key: 'т', code: 'KeyN', metaKey: true });

        expect(ui.forProject('p').draft).toBe(true);
    });

    it('works from a text field, such as the message box, where a bare N is text', () => {
        const input = document.createElement('input');

        document.body.append(input);

        try {
            press({ key: 'n', code: 'KeyN', metaKey: true }, input);

            expect(ui.forProject('p').draft).toBe(true);

            ui.forProject('p').openChat(null);
            press({ key: 'n', code: 'KeyN' }, input);

            expect(ui.forProject('p').draft).toBe(false);
        } finally {
            input.remove();
        }
    });

    it('stays off while a dialog is open', () => {
        const overlay = document.createElement('div');

        overlay.dataset.modalOverlay = '';
        document.body.append(overlay);

        try {
            press({ key: 'n', code: 'KeyN', metaKey: true });

            expect(ui.forProject('p').draft).toBe(false);
        } finally {
            overlay.remove();
        }
    });

    it('needs a selected project, and leaves the key to the page without one', () => {
        runInAction(() => {
            root.selectedProjectId = null;
        });

        const event = press({ key: 'n', code: 'KeyN', metaKey: true });

        expect(event.defaultPrevented).toBe(false);
        expect(commandHint(NEW_CHAT_COMMAND, registry)).toBeUndefined();
    });

    it('shows its keys as the hint of the New chat row', () => {
        expect(commandHint(NEW_CHAT_COMMAND, registry)).toEqual([['meta', 'n']]);
    });
});

describe('the terminal key', () => {
    const state = () => ({ open: ui.forProject('p').sidePanelOpen, tab: ui.forProject('p').sidePanelTab });
    const press_ = (target?: EventTarget) => press({ key: '`', code: 'Backquote', ctrlKey: true }, target);

    it('opens the panel on the Terminal tab, goes back to the tab it was on when pressed over another one, and shuts the panel on a second press', () => {
        const first = press_();

        expect(state()).toEqual({ open: true, tab: 'terminal' });
        expect(first.defaultPrevented).toBe(true);

        ui.forProject('p').showSidePanelTab('files');
        press_();
        expect(state()).toEqual({ open: true, tab: 'terminal' });

        press_();
        expect(state()).toEqual({ open: false, tab: 'terminal' });
    });

    it("works from a text field, which is where the terminal's own input is", () => {
        const input = document.createElement('textarea');

        document.body.append(input);

        try {
            press_(input);
            expect(state().open).toBe(true);
        } finally {
            input.remove();
        }
    });

    it('does nothing where the window shows no project, and shows its key as a hint where it can run', () => {
        expect(commandHint('sidePanel.terminal', registry)).toEqual([['ctrl', '`']]);

        runInAction(() => {
            screen.shown = false;
        });
        press_();

        expect(state().open).toBe(false);
        expect(commandHint('sidePanel.terminal', registry)).toBeUndefined();
    });
});

describe('the side panel', () => {
    const panelOpen = () => ui.forProject('p').sidePanelOpen;

    it("opens and shuts the selected project's panel on Cmd+Esc", () => {
        const first = press({ key: 'Escape', code: 'Escape', metaKey: true });

        expect(panelOpen()).toBe(true);
        expect(first.defaultPrevented).toBe(true);

        press({ key: 'Escape', code: 'Escape', metaKey: true });

        expect(panelOpen()).toBe(false);
        expect(ui.forProject('other').sidePanelOpen).toBe(false);
    });

    it('has Cmd+Esc on a Mac and Ctrl+Shift+B elsewhere, where Ctrl+Esc is the Start menu', () => {
        expect(commandPresses({ keys: SIDE_PANEL_KEYS }, 'darwin')).toEqual([['meta', 'escape']]);
        expect(commandPresses({ keys: SIDE_PANEL_KEYS }, 'win32')).toEqual([['ctrl', 'shift', 'b']]);
    });

    it('works from a text field, since the message box is where a hand is', () => {
        const input = document.createElement('input');

        document.body.append(input);

        try {
            press({ key: 'Escape', code: 'Escape', metaKey: true }, input);

            expect(panelOpen()).toBe(true);
        } finally {
            input.remove();
        }
    });

    it('does nothing, and leaves the key to the page, where the window shows no project (Settings, loading), and takes neither a plain Esc nor Cmd+Shift+B', () => {
        runInAction(() => {
            screen.shown = false;
        });

        const event = press({ key: 'Escape', code: 'Escape', metaKey: true });

        expect(panelOpen()).toBe(false);
        expect(event.defaultPrevented).toBe(false);

        runInAction(() => {
            screen.shown = true;
        });

        const plain = press({ key: 'Escape', code: 'Escape' });

        press({ key: 'B', code: 'KeyB', metaKey: true, shiftKey: true });

        expect(panelOpen()).toBe(false);
        expect(plain.defaultPrevented).toBe(false);
    });

    it('shows its key as the hint of the toggle button, and none where it cannot run', () => {
        expect(commandHint('sidePanel.toggle', registry)).toEqual([['meta', 'escape']]);

        runInAction(() => {
            screen.shown = false;
        });

        expect(commandHint('sidePanel.toggle', registry)).toBeUndefined();
    });
});

describe('the expanded side panel', () => {
    const expanded = () => ui.forProject('p').sidePanelExpanded;
    const expand = (target?: EventTarget) =>
        press({ key: 'Enter', code: 'Enter', metaKey: true, shiftKey: true }, target);

    it('has Cmd+Shift+Enter on a Mac and Ctrl+Shift+Enter elsewhere', () => {
        expect(commandPresses({ keys: SIDE_PANEL_EXPAND_KEYS }, 'darwin')).toEqual([['shift', 'meta', 'enter']]);
        expect(commandPresses({ keys: SIDE_PANEL_EXPAND_KEYS }, 'win32')).toEqual([['ctrl', 'shift', 'enter']]);
    });

    it('expands the open panel and gives the chat its place back on a second press, from a text field too', () => {
        ui.forProject('p').toggleSidePanel();

        const first = expand();

        expect(expanded()).toBe(true);
        expect(first.defaultPrevented).toBe(true);

        const input = document.createElement('input');

        document.body.append(input);

        try {
            expand(input);
            expect(expanded()).toBe(false);
        } finally {
            input.remove();
        }
    });

    it('does nothing on Info after switching from an expanded tab', () => {
        const project = ui.forProject('p');
        project.openSidePanelTab('files');
        expand();
        project.openSidePanelTab('info');

        expect(project.sidePanelCoversChat).toBe(false);
        const event = expand();
        expect(event.defaultPrevented).toBe(false);
        expect(project.sidePanelCoversChat).toBe(false);
        expect(commandHint('sidePanel.expand', registry)).toBeUndefined();
        project.openSidePanelTab('files');
        expect(project.sidePanelCoversChat).toBe(true);
    });

    it('expands the Tasks tab from beside the chat to wide and back', () => {
        ui.forProject('p').openSidePanelTab('tasks');
        expect(expanded()).toBe(false);
        expect(commandHint('sidePanel.expand', registry)).toEqual([['shift', 'meta', 'enter']]);

        const event = expand();

        expect(expanded()).toBe(true);
        expect(event.defaultPrevented).toBe(true);

        expand();
        expect(expanded()).toBe(false);
    });

    it('does nothing, and leaves the key to the page, while the panel is shut or the window shows no project', () => {
        const shut = expand();

        expect(expanded()).toBe(false);
        expect(shut.defaultPrevented).toBe(false);
        expect(commandHint('sidePanel.expand', registry)).toBeUndefined();

        ui.forProject('p').toggleSidePanel();
        expect(commandHint('sidePanel.expand', registry)).toEqual([['shift', 'meta', 'enter']]);

        runInAction(() => {
            screen.shown = false;
        });

        const away = expand();

        expect(expanded()).toBe(false);
        expect(away.defaultPrevented).toBe(false);
    });
});

describe('the tabs of the side panel', () => {
    const state = () => ({ open: ui.forProject('p').sidePanelOpen, tab: ui.forProject('p').sidePanelTab });
    const digit = (value: string, extra: KeyboardEventInit = {}, target?: EventTarget) =>
        press({ key: value, code: `Digit${value}`, metaKey: true, ...extra }, target);

    it('opens the panel tabs in rail order with Cmd+1 through Cmd+5', () => {
        const first = digit('1');

        expect(state()).toEqual({ open: true, tab: 'files' });
        expect(first.defaultPrevented).toBe(true);

        digit('2');
        expect(state()).toEqual({ open: true, tab: 'changes' });

        digit('0');
        expect(state()).toEqual({ open: true, tab: 'info' });
        digit('0');
        expect(state()).toEqual({ open: false, tab: 'info' });

        digit('3');
        expect(state()).toEqual({ open: true, tab: 'terminal' });

        digit('4');
        expect(state()).toEqual({ open: true, tab: 'tasks' });

        digit('5');
        expect(state()).toEqual({ open: true, tab: 'browser' });

        runInAction(() => ui.forProject('p').toggleSidePanel());
        expect(state()).toEqual({ open: false, tab: 'browser' });

        digit('2');
        expect(state()).toEqual({ open: true, tab: 'changes' });
        expect(ui.forProject('other').sidePanelOpen).toBe(false);
    });

    it('shuts the panel when the tab that is shown is picked again, and opens it on that tab with the next press', () => {
        digit('1');
        digit('1');

        expect(state()).toEqual({ open: false, tab: 'files' });

        digit('1');

        expect(state()).toEqual({ open: true, tab: 'files' });

        // Another tab's key only changes the tab.
        digit('2');
        expect(state()).toEqual({ open: true, tab: 'changes' });
    });

    it('works from a text field', () => {
        const input = document.createElement('input');

        document.body.append(input);

        try {
            digit('1', {}, input);
            expect(state()).toEqual({ open: true, tab: 'files' });

            digit('2', {}, input);
            expect(state().tab).toBe('changes');
        } finally {
            input.remove();
        }
    });

    it('does nothing, and leaves the key to the page, where the window shows no project, and takes no other digit or modifier', () => {
        runInAction(() => {
            screen.shown = false;
        });

        const event = digit('1');

        expect(state().open).toBe(false);
        expect(event.defaultPrevented).toBe(false);

        runInAction(() => {
            screen.shown = true;
        });
        digit('7');
        digit('1', { shiftKey: true });
        digit('1', { metaKey: false });
        digit('1', { altKey: true });

        expect(state().open).toBe(false);
    });

    it('has Cmd on a Mac and Ctrl elsewhere, and shows the key as the hint of the tab', () => {
        expect(commandPresses({ keys: sidePanelTabKeys('info') }, 'win32')).toEqual([['ctrl', '0']]);
        expect(commandPresses({ keys: sidePanelTabKeys('terminal') }, 'win32')).toEqual([['ctrl', '3']]);
        expect(commandPresses({ keys: sidePanelTabKeys('tasks') }, 'win32')).toEqual([['ctrl', '4']]);
        expect(commandPresses({ keys: sidePanelTabKeys('browser') }, 'win32')).toEqual([['ctrl', '5']]);
        expect(commandPresses({ keys: sidePanelTabKeys('changes') }, 'win32')).toEqual([['ctrl', '2']]);
        expect(commandHint('sidePanel.tab.files', registry)).toEqual([['meta', '1']]);

        runInAction(() => {
            screen.shown = false;
        });

        expect(commandHint('sidePanel.tab.files', registry)).toBeUndefined();
    });
});

it('reopens browser tabs from the panel, and from outside it only when a tab was just closed', async () => {
    let reopenable = false;
    const command = vi.fn(async (request: { type: string }) => ({
        tabs: [],
        selectedId: null,
        reopenable: request.type === 'state' && reopenable,
    }));
    (window as unknown as { desktop: unknown }).desktop = { browser: { command } };
    const chrome = document.createElement('input');
    chrome.dataset.browserToastAnchor = '';
    document.body.append(chrome);
    chrome.focus();
    ui.forProject('p').openSidePanelTab('browser');
    press({ key: 't', metaKey: true, shiftKey: true });
    expect(command.mock.calls).toEqual([[{ type: 'reopen', space: 'p' }]]);
    // The panel shut with the last tab: nothing to reopen means nothing happens.
    ui.forProject('p').closeSidePanel();
    command.mockClear();
    press({ key: 't', metaKey: true, shiftKey: true });
    await vi.waitFor(() => expect(command.mock.calls).toEqual([[{ type: 'state' }]]));
    expect(ui.forProject('p').sidePanelOpen).toBe(false);
    // A tab closed a moment ago brings the panel back and reopens it.
    reopenable = true;
    command.mockClear();
    press({ key: 't', metaKey: true, shiftKey: true });
    await vi.waitFor(() => expect(command.mock.calls).toContainEqual([{ type: 'reopen', space: 'p' }]));
    expect(ui.forProject('p').sidePanelOpen).toBe(true);
    command.mockClear();
    browserOn = false;
    press({ key: 't', metaKey: true, shiftKey: true });
    expect(command.mock.calls).toHaveLength(0);
    chrome.remove();
    delete (window as { desktop?: unknown }).desktop;
});

describe('Mod+W close shortcut', () => {
    it('closes an active closeTarget when focused inside it, and passes through when canClose is false', () => {
        const panel = document.createElement('div');
        const inner = document.createElement('textarea');
        panel.append(inner);
        document.body.append(panel);

        let canClose = true;
        const close = vi.fn();
        const dispose = registerCloseTarget(panel, { canClose: () => canClose, close });

        try {
            inner.focus();
            const handled = press({ key: 'w', code: 'KeyW', metaKey: true }, inner);
            expect(handled.defaultPrevented).toBe(true);
            expect(close).toHaveBeenCalledOnce();

            canClose = false;
            const passed = press({ key: 'w', code: 'KeyW', metaKey: true }, inner);
            expect(passed.defaultPrevented).toBe(false);
            expect(close).toHaveBeenCalledOnce();
        } finally {
            dispose();
            panel.remove();
        }
    });

    it('closes an open chat or draft into checkout overview and does nothing once already in checkout overview', () => {
        const folder = { id: 'fld_1', path: '/repo/clowdy' };
        const workspace = {
            id: 'wks_1',
            folderId: 'fld_1',
            path: '/repo/worktrees/w1',
            branch: 'clowdy/dev',
            ready: true,
        };
        const projectState = {
            id: 'p',
            project: { id: 'p', name: 'Clowdy', folders: [folder] },
            chats: new Map([
                [
                    'cht_1',
                    {
                        id: 'cht_1',
                        projectId: 'p',
                        folderId: 'fld_1',
                        workspace,
                        title: 'Chat',
                        createdAt: 1,
                        updatedAt: 1,
                    },
                ],
            ]),
            runs: new Map(),
        } as unknown as ShellCommandsRoot['selectedProject'];

        runInAction(() => {
            Object.defineProperty(root, 'selectedProject', { value: projectState, configurable: true });
        });

        const projectUi = ui.forProject('p');
        projectUi.openChat('cht_1');

        const first = press({ key: 'w', code: 'KeyW', metaKey: true });
        expect(first.defaultPrevented).toBe(true);
        expect(projectUi.chatId).toBeNull();
        expect(projectUi.checkout).toMatchObject({
            folder,
            workspace,
            title: 'clowdy/dev',
            daemonId: null,
        });

        // Already on checkout overview: Cmd+W does nothing.
        const second = press({ key: 'w', code: 'KeyW', metaKey: true });
        expect(second.defaultPrevented).toBe(false);

        // Also closes a draft back to checkout overview.
        projectUi.openDraft([], 'fld_1');
        expect(projectUi.draft).toBe(true);
        const third = press({ key: 'w', code: 'KeyW', metaKey: true });
        expect(third.defaultPrevented).toBe(true);
        expect(projectUi.draft).toBe(false);
        expect(projectUi.checkout).toMatchObject({ folder, daemonId: null });
    });

    it('closes a subagent run or fallback chat into its own folder/worktree checkout and skips disconnected bindings', () => {
        const mainFolder = { id: 'fld_main', path: '/repo/main' };
        const extraFolder = { id: 'fld_extra', path: '/repo/extra' };
        const worktree = {
            id: 'wks_extra',
            folderId: 'fld_extra',
            path: '/repo/worktrees/extra',
            branch: 'feat/run',
            ready: true,
        };
        const projectState = {
            id: 'p',
            project: { id: 'p', name: 'Clowdy', folders: [mainFolder, extraFolder] },
            chats: new Map([
                [
                    'cht_main',
                    {
                        id: 'cht_main',
                        projectId: 'p',
                        folderId: 'fld_main',
                        title: 'Main',
                        createdAt: 1,
                        updatedAt: 1,
                    },
                ],
                [
                    'cht_extra',
                    {
                        id: 'cht_extra',
                        projectId: 'p',
                        folderId: 'fld_extra',
                        workspace: worktree,
                        orchestratorRunId: 'run_root',
                        title: 'Extra',
                        createdAt: 2,
                        updatedAt: 2,
                    },
                ],
            ]),
            runs: new Map([
                [
                    'run_sub',
                    {
                        id: 'run_sub',
                        chatId: 'cht_extra',
                        rootRunId: 'run_root',
                        parentRunId: 'run_root',
                        projectId: 'p',
                        status: 'done',
                        createdAt: 3,
                    },
                ],
            ]),
        } as unknown as ShellCommandsRoot['selectedProject'];

        runInAction(() => {
            Object.defineProperty(root, 'selectedProject', { value: projectState, configurable: true });
        });

        const projectUi = ui.forProject('p');

        // Subagent run whose owning chat is in extraFolder/worktree while ui.chatId still points to cht_main.
        projectUi.openChat('cht_main');
        projectUi.openRun('run_sub');
        expect(press({ key: 'w', code: 'KeyW', metaKey: true }).defaultPrevented).toBe(true);
        expect(projectUi.checkout).toMatchObject({ folder: extraFolder, workspace: worktree, title: 'feat/run' });

        // Fallback chat when ui.chatId is null picks the newest visible chat (cht_extra) and opens its folder/worktree.
        projectUi.openChat(null);
        expect(press({ key: 'w', code: 'KeyW', metaKey: true }).defaultPrevented).toBe(true);
        expect(projectUi.checkout).toMatchObject({ folder: extraFolder, workspace: worktree, title: 'feat/run' });

        // Disconnected remote binding shows Unreachable, so Cmd+W does nothing.
        projectUi.openDraft([], 'fld_main');
        runInAction(() => {
            Object.defineProperty(root, 'activePlaceBinding', {
                value: () => ({ daemonId: 'remote-1', isLocal: false, status: 'offline' }),
                configurable: true,
            });
        });
        expect(press({ key: 'w', code: 'KeyW', metaKey: true }).defaultPrevented).toBe(false);
        expect(projectUi.checkout).toBeNull();
    });
});

describe('add space shortcut', () => {
    it('opens the Add space dialog on Cmd+Shift+N when ready, over Settings, and stays off while loading or behind another dialog', () => {
        const create = vi.spyOn(Modal, 'create').mockImplementation(() => ({}) as Modal);
        expect(commandHint(ADD_SPACE_COMMAND, registry)).toEqual([['shift', 'meta', 'n']]);

        runInAction(() => {
            loading.phase = 'unreachable';
        });
        expect(press({ key: 'n', code: 'KeyN', metaKey: true, shiftKey: true }).defaultPrevented).toBe(false);
        expect(create).not.toHaveBeenCalled();

        runInAction(() => {
            loading.phase = 'ready';
        });
        const input = document.body.appendChild(document.createElement('textarea'));
        expect(press({ key: 'n', code: 'KeyN', metaKey: true, shiftKey: true }, input).defaultPrevented).toBe(true);
        expect(create).toHaveBeenCalledOnce();
        expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: 'add-space' }));
        input.remove();

        // Works over the Settings dialog itself.
        create.mockClear();
        ui.openSettings('projects');
        const settingsOverlay = document.createElement('div');
        settingsOverlay.setAttribute('data-modal-overlay', '');
        const settingsDialog = document.createElement('div');
        settingsDialog.setAttribute('role', 'dialog');
        settingsDialog.setAttribute('data-name', 'settings');
        document.body.append(settingsOverlay, settingsDialog);
        expect(press({ key: 'n', code: 'KeyN', metaKey: true, shiftKey: true }).defaultPrevented).toBe(true);
        expect(create).toHaveBeenCalledOnce();

        // Blocked when another dialog is open on top.
        create.mockClear();
        const nestedDialog = document.createElement('div');
        nestedDialog.setAttribute('role', 'dialog');
        nestedDialog.setAttribute('data-name', 'add-space');
        document.body.append(nestedDialog);
        expect(press({ key: 'n', code: 'KeyN', metaKey: true, shiftKey: true }).defaultPrevented).toBe(false);
        expect(create).not.toHaveBeenCalled();

        settingsOverlay.remove();
        settingsDialog.remove();
        nestedDialog.remove();
        ui.closeSettings();
    });
});
