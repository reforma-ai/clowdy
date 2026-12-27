import { agentCommands } from '../features/agents/agentCommands';
import { filesCommands } from '../features/files/filesCommands';
import { quickSearchCommands } from '../features/quickSearch/quickSearchCommands';
import { type TaskCommandDeps, taskCommands } from '../features/tasks/taskCommands';
import { type Command, createRegistry, hotkeys, type Platform } from '../hotkeys';
import { type HelpEntry, helpEntries } from '../hotkeys/helpEntries';
import { selectionReplyCommand } from '../stream/selectionReplyCommand';
import { findCommands } from './findCommands';
import { shellCommands } from './shellCommands';

/**
 * Every command of the app as the app registers them, section by section, built with stand-ins for what they read at run time. The builders only read their
 * dependencies inside handlers and `when`, and the registry may ask a `when`: this list is about the keys and the titles.
 *
 * A section registers its commands while it is mounted, and Settings takes the section's place, so the registry cannot say what the sections offer while Settings is open.
 * The shortcuts page (`shortcutEntries`) and the keymap test read this list instead. A command defined in a new place goes here too.
 */
export function wholeKeymap(): Command[] {
    // Any property and any call of it is the stand-in again, so a `when` that asks a store inside a store has an answer.
    const nothing: never = new Proxy(() => nothing, { get: () => nothing }) as never;
    const app = [
        ...shellCommands(nothing),
        ...findCommands({ open: () => undefined, next: () => undefined, previous: () => undefined }),
        ...quickSearchCommands({ open: () => undefined, available: () => true }),
    ].map((command): Command => ({ ...command, scope: 'app' }));

    return [
        ...app,
        ...taskCommands(nothing as TaskCommandDeps),
        ...agentCommands({ list: () => null, ids: () => [], openId: () => undefined }),
        ...filesCommands({ toggleHidden: () => undefined }),
        selectionReplyCommand('selection-reply', () => undefined),
    ];
}

/** Every command of the app with the ways to type it on `platform`, in the order the sections define them, for the shortcuts page. */
export function shortcutEntries(platform: Platform = hotkeys.platform): HelpEntry[] {
    const registry = createRegistry(platform);

    for (const command of wholeKeymap()) registry.defineCommand(command);

    return helpEntries(registry);
}
