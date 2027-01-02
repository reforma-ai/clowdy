import { extractShellCommand } from './shellCommand';

import type { StreamItem } from '@clowdy/protocol';

/** An automation that an agent saved, as the answer of the command names it. Its state is asked of Cloud. */
export interface SavedAutomation {
    id: string;
    /** The name it was saved with, for an automation that is gone. */
    name: string;
}

/** `new` and `save`, also with the document written to a file before them in one command. */
const SAVE =
    /(?:^|[\s;&|/"'])(?:clowdy(?:\.exe)?|\$CLOWDY_CLI)["']?\s+automation\s+(?:new|save)\b(?!.*\s(?:--help|-h)\b)/;
/** The answer begins with these three, whatever else the command printed around it. */
const ANSWER = /\{\s*"id":\s*"([^"\\]+)",\s*"name":\s*("(?:[^"\\]|\\.)*"),\s*"enabled":/g;

const known = new WeakMap<StreamItem, SavedAutomation | null>();

function read({ body }: StreamItem): SavedAutomation | null {
    if (body.kind !== 'tool' || body.state !== 'done' || typeof body.output !== 'string') return null;
    const command = extractShellCommand(body.name, body.input);
    if (!command || !SAVE.test(typeof command === 'string' ? command : command.join(' '))) return null;
    const answer = [...body.output.matchAll(ANSWER)].at(-1);
    if (!answer) return null;
    try {
        return { id: answer[1]!, name: JSON.parse(answer[2]!) as string };
    } catch {
        return null;
    }
}

/** The automation a command of the agent saved. */
export function savedAutomation(item: StreamItem): SavedAutomation | undefined {
    let saved = known.get(item);
    if (saved === undefined) {
        saved = read(item);
        known.set(item, saved);
    }
    return saved ?? undefined;
}

/** The last save of each automation in a stream, by the item that made it: the chat has one card for an automation, where it was saved last. */
export function lastAutomationSaves(items: readonly StreamItem[]): ReadonlyMap<StreamItem, SavedAutomation> {
    const last = new Map<string, StreamItem>();
    for (const item of items) {
        const saved = savedAutomation(item);
        if (saved) last.set(saved.id, item);
    }
    return new Map([...last.values()].map(item => [item, savedAutomation(item)!]));
}
