/** What the agents do with a visitor's own message. No model reads it, and the answer says so: the turn shows how work goes, on the files of the chat's Space. */

import { seconds } from '../runtime/clock';
import { bash, grep, read } from './build';
import { follow, Turn } from './turn';

import type { FixtureTurn } from '@clowdy/app/daemon/fixtureTransport';
import type { DemoTransport } from '../runtime/DemoTransport';

const NOTE = 'docs/request.md';
const INSTALL = '[Install Clowdy](https://clowdy.app)';
const CODE = /\.(tsx?|vue|rs|swift|css)$/;

/** The words of a message that can be looked for in code. */
const wordsOf = (text: string) => [...new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? [])].slice(0, 12);

/** The files that have the most of these words, or the first ones. */
export function filesFor(text: string, files: Record<string, string>): { word?: string; paths: string[] } {
    const words = wordsOf(text);
    const code = Object.entries(files).filter(([path]) => CODE.test(path));
    const found = code
        .map(([path, content]) => {
            const place = `${path}\n${content}`.toLowerCase();

            return { path, words: words.filter(word => place.includes(word)) };
        })
        .filter(file => file.words.length > 0)
        .sort((one, other) => other.words.length - one.words.length);

    return found.length > 0
        ? { word: found[0]!.words[0], paths: found.slice(0, 2).map(({ path }) => path) }
        : { paths: code.slice(0, 2).map(([path]) => path) };
}

const noteOf = (text: string) =>
    `# Your request\n\n${text
        .trim()
        .split('\n')
        .map(line => `> ${line}`.trimEnd())
        .join('\n')}\n`;

async function answer(transport: DemoTransport, { chat, run, message, end }: FixtureTurn): Promise<void> {
    const text = message?.kind === 'user' ? message.text : '';
    const turn = new Turn(transport, run.id);
    const folder = transport.device.data.projects
        .find(({ id }) => id === chat.projectId)
        ?.folders.find(({ id }) => id === chat.folderId);
    const files =
        folder && transport.device.repositories.some(({ path }) => path === folder.path)
            ? transport.device.files[folder.path]
            : undefined;

    await seconds(0.6);

    if (!folder || !files || text.trim() === '') {
        await turn.think('This is a demo, so there is no model behind me. I should say that first.', 1.5);
        await turn.say(
            `This is a demo, so no model read your message. The chats in **Orbit** show the most: agents at work, questions with mockups and pull requests.\n\n${INSTALL} and I'll answer for real.`
        );
        if (turn.isOn) end();

        return;
    }

    const { word, paths } = filesFor(text, files);

    turn.plan([
        ['Find the code it is about', 'Reading the code'],
        ['Write the request down', 'Writing it down'],
        ['Check the change', 'Checking the change'],
    ]);
    await turn.think('I look for the words of the message in the code first, and then write down what to do.', 1.8);
    if (word) await turn.call(grep(word, '.', paths.join('\n')), 1);
    for (const path of paths) await turn.call(read(path, files[path]), 0.9);

    turn.progress(1);

    const place = {
        projectId: chat.projectId,
        folderId: folder.id,
        ...(chat.workspace && { workspaceId: chat.workspace.id }),
    };
    const note = noteOf(text);
    const isKnown = await transport.hasFile(place, NOTE);

    await turn.change(place, NOTE, note, 1.4);
    turn.progress(2);

    const lines = note.trimEnd().split('\n').length;

    await turn.call(bash('git status --short', 'See what changed', `${isKnown ? ' M' : '??'} ${NOTE}`), 1);
    turn.progress(3);
    await turn.say(
        `This is a demo, so no model read your message. The rest works: I wrote your request to \`${NOTE}\` (${lines} lines), and it is waiting in **Changes** for you to read and commit.\n\n${INSTALL} and I'll do the work itself, on your own code.`
    );
    if (turn.isOn) end();
}

export function answerVisitors(transport: DemoTransport): void {
    transport.onTurn = turn => {
        // The agent answers the news of its threads in its own words.
        if (turn.message?.kind !== 'user' || turn.message.from !== undefined) return false;

        follow(answer(transport, turn), turn.end);

        return true;
    };
}
