// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { type RootStore, RootStoreProvider } from '../../../stores';
import { Composer } from '../Composer';
import { draftOf, messageOf } from '../composerDrafts';
import { modelStore } from '../modelTestKit';
import { DISCARDED, type DictationNote, dictation, KEPT_UNSENT } from './dictationStore';

import type { Chat } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { SpeechBridge, SpeechModelStatus, SpeechState } from '../../../../shared/speech';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The microphone of the real message box, over a speech bridge and a recorder in memory: where the text lands, and when it is sent. */

const MODEL = {
    id: 'm',
    name: 'Parakeet TDT 0.6B v3',
    credit: 'NVIDIA, CC BY 4.0',
    url: 'https://example.com',
    size: 670_000_000,
};

const transport = {
    getAnnotationDraftState: vi.fn(async () => ({ revision: 0, annotations: [] })),
    getDocsTree: vi.fn(async () => []),
    getProjectFiles: vi.fn(async () => []),
    getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
};

let container: HTMLDivElement;
let root: Root;
let command: ReturnType<typeof vi.fn>;
let chatNumber = 0;
let answer: { resolve: (text: string) => void; reject: (error: Error) => void } | undefined;
let recording: { level: () => number; stop: Mock<() => Promise<Blob>>; cancel: Mock<() => void> } | undefined;
let notify: Mock<(note: DictationNote) => void>;
let bridge: SpeechBridge & { install: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
let stopDictation: () => void;

const newChat = (): Chat => ({
    id: `dictation-${++chatNumber}`,
    projectId: 'p',
    title: 'Chat',
    mode: 'autopilot',
    orchestratorRunId: 'r-1',
    createdAt: 0,
    updatedAt: 0,
});

function startDictation(status: SpeechModelStatus | undefined) {
    const state: SpeechState = { model: MODEL, install: status ?? { status: 'ready' } };

    bridge = {
        state: async () => state,
        onChange: () => () => undefined,
        install: vi.fn(async () => undefined),
        cancelInstall: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
        requestMicrophone: async () => 'granted',
        transcribe: () =>
            new Promise<string>((resolve, reject) => {
                answer = { resolve, reject };
            }),
        cancelTranscription: async () => undefined,
    };
    notify = vi.fn<(note: DictationNote) => void>();
    stopDictation = dictation.start(status === undefined ? undefined : bridge, {
        notify,
        recorder: {
            open: async () => {
                recording = {
                    level: () => 0.5,
                    stop: vi.fn(async () => new Blob(['clip'])),
                    cancel: vi.fn<() => void>(),
                };

                return recording;
            },
            decode: async () => new Float32Array(16_000),
        },
    });
}

let shown: { chat: Chat; props: { hidden?: boolean } } | undefined;
/** The project's chats: a chat drawn once stays in it until a test deletes it. */
let chats: Map<string, Chat>;

async function render(chat: Chat, props: { hidden?: boolean } = {}) {
    shown = { chat, props };
    chats.set(chat.id, chat);
    const store = {
        command,
        transport,
        skillsRevision: 0,
        selectedProject: {
            project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] },
            taskList: [],
            chats,
        },
        ...(await modelStore()),
    };

    await act(async () => {
        root.render(
            <RootStoreProvider value={store as unknown as RootStore}>
                <Composer chat={chat} run={undefined} hidden={props.hidden} />
            </RootStoreProvider>
        );
    });
}

const field = () => container.querySelector<HTMLElement>('[contenteditable="true"]')!;
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
const written = () => messageOf(editor().getJSON());
const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
/**
 * Lets the dictation's promises run, then draws the box again: the app's build makes every component follow the MobX stores it reads
 * (`babel-plugin-observing-components`), which the test build does not run.
 */
async function settle() {
    await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    if (shown) await render(shown.chat, shown.props);
}

async function press(name: string) {
    const target = button(name) ?? document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);

    expect(target, name).not.toBeNull();
    await act(async () => {
        target!.click();
    });
    await settle();
}

function type(value: string) {
    act(() => {
        editor().commands.insertContent(value);
    });
}

/** Records and stops, leaving the clip with the recognizer. */
async function dictateUntilTranscribing() {
    await press('Dictate');
    expect(button('Stop and add to draft')).not.toBeNull();
    await press('Stop and add to draft');
    expect(answer).toBeDefined();
}

/** Whether the box shows its own controls, which the dictation's bar replaces. */
const controlsShown = () => button('Attach files') !== null && button('Send') !== null;
const sent = () => command.mock.calls.filter(([input]) => (input as { type: string }).type === 'chat.send');

async function answerWith(text: string) {
    await act(async () => answer!.resolve(text));
    await settle();
}

beforeEach(() => {
    command = vi.fn(async () => ({ ok: true, requestId: 'request-1', data: {} }));
    answer = undefined;
    recording = undefined;
    shown = undefined;
    chats = new Map();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    stopDictation();
});

describe('the microphone', () => {
    it('is absent without the bridge and on a computer that cannot run the model', async () => {
        startDictation(undefined);
        await render(newChat());
        await settle();
        expect(button('Dictate')).toBeNull();

        stopDictation();
        startDictation({ status: 'unsupported', detail: 'No runtime' });
        await render(newChat());
        await settle();
        expect(button('Dictate')).toBeNull();
    });

    it('opens the download popover while the model is missing, and Download asks main for it', async () => {
        startDictation({ status: 'missing' });
        await render(newChat());
        await settle();
        await press('Dictate');

        expect(document.body.textContent).toContain('Download Parakeet TDT 0.6B v3 (670 MB)');
        expect(document.body.textContent).toContain('audio is never sent anywhere');
        const download = [...document.querySelectorAll('button')].find(item => item.textContent === 'Download');

        await act(async () => download!.click());
        expect(bridge.install).toHaveBeenCalledOnce();
        expect(recording).toBeUndefined();
    });
});

describe('dictated text', () => {
    it('lands at the end of the latest draft, after what was typed meanwhile, and is not sent', async () => {
        startDictation({ status: 'ready' });
        const chat = newChat();

        await render(chat);
        await settle();
        type('Fix the header');
        await press('Dictate');
        type(' today');
        await press('Stop and add to draft');
        type(' please');
        await answerWith('and the footer');

        expect(written()).toBe('Fix the header today please  \nand the footer');
        expect(messageOf(draftOf(chat.id))).toBe('Fix the header today please  \nand the footer');
        expect(command).not.toHaveBeenCalled();
        expect(button('Dictate')).not.toBeNull();
    });

    it('adds no blank line to a draft that ends in a new line', async () => {
        startDictation({ status: 'ready' });
        const chat = newChat();

        await render(chat);
        await settle();
        type('First line');
        act(() => {
            editor().commands.setHardBreak();
        });
        await dictateUntilTranscribing();
        await answerWith('second line');

        expect(written()).toBe('First line  \nsecond line');
        expect(messageOf(draftOf(chat.id))).toBe('First line  \nsecond line');
    });

    it("goes to its own chat's draft when another chat is shown by the time it arrives", async () => {
        startDictation({ status: 'ready' });
        const first = newChat();
        const second = newChat();

        await render(first);
        await settle();
        type('First draft');
        await dictateUntilTranscribing();
        await render(second);
        await settle();
        type('Second draft');
        await answerWith('Spoken words');

        expect(written()).toBe('Second draft');
        expect(messageOf(draftOf(second.id))).toBe('Second draft');
        expect(messageOf(draftOf(first.id))).toBe('First draft  \nSpoken words');
        expect(notify).not.toHaveBeenCalled();
        expect(command).not.toHaveBeenCalled();

        await render(first);
        await settle();
        expect(written()).toBe('First draft  \nSpoken words');
    });

    it('arrives after cancel is ignored', async () => {
        startDictation({ status: 'ready' });
        const chat = newChat();

        await render(chat);
        await settle();
        await dictateUntilTranscribing();
        await press('Cancel transcription');
        await answerWith('Too late');

        expect(messageOf(draftOf(chat.id))).toBe('');
        expect(button('Dictate')).not.toBeNull();
    });
});

describe('the bar', () => {
    it('takes the place of the controls while recording and gives them back after', async () => {
        startDictation({ status: 'ready' });
        await render(newChat());
        await settle();
        expect(controlsShown()).toBe(true);

        await press('Dictate');
        expect(controlsShown()).toBe(false);
        expect(button('Cancel dictation')).not.toBeNull();
        expect(button('Stop and send')).not.toBeNull();
        expect(document.activeElement).toBe(button('Stop and add to draft'));
        expect(container.querySelector('[role="timer"]')?.textContent).toBe('0:00');

        await press('Stop and add to draft');
        // While the clip is transcribed only Cancel acts; Stop spins.
        expect(button('Cancel transcription')).not.toBeNull();
        expect(button('Stop and send')!.disabled).toBe(true);
        expect(controlsShown()).toBe(false);

        await answerWith('Hello');
        expect(controlsShown()).toBe(true);
        expect(button('Cancel transcription')).toBeNull();
    });

    it('Send adds the text and sends the message at once', async () => {
        startDictation({ status: 'ready' });
        const chat = newChat();

        await render(chat);
        await settle();
        type('Please');
        await press('Dictate');
        await press('Stop and send');
        expect(sent()).toHaveLength(0);
        await answerWith('fix the footer');

        await settle();
        expect(sent()).toHaveLength(1);
        expect(sent()[0]![0]).toMatchObject({ text: 'Please  \nfix the footer' });
        expect(sent()[0]![0]).toMatchObject({ type: 'chat.send', chatId: chat.id });
    });
});

describe('a chat being dictated into', () => {
    it('keeps recording while another chat is open, and its box brings the bar back', async () => {
        startDictation({ status: 'ready' });
        const first = newChat();
        const second = newChat();

        await render(first);
        await settle();
        await press('Dictate');
        await render(second);
        await settle();

        expect(recording!.cancel).not.toHaveBeenCalled();
        expect(dictation.phase.kind).toBe('recording');
        expect(dictation.dictatingDraft).toBe(first.id);
        // The other chat keeps its controls.
        expect(button('Stop and add to draft')).toBeNull();
        expect(button('Attach files')).not.toBeNull();

        await render(first);
        await settle();
        expect(button('Stop and add to draft')).not.toBeNull();
        expect(controlsShown()).toBe(false);
    });

    it('keeps recording when the box leaves the page, and a new box of the chat takes it back', async () => {
        startDictation({ status: 'ready' });
        const chat = newChat();

        await render(chat);
        await settle();
        await press('Dictate');

        act(() => root.unmount());
        root = createRoot(container);
        expect(recording!.cancel).not.toHaveBeenCalled();
        expect(dictation.phase.kind).toBe('recording');

        await render(chat);
        await settle();
        await press('Stop and add to draft');
        await answerWith('Back again');
        expect(messageOf(draftOf(chat.id))).toBe('Back again');
    });

    it('keeps a message to send in its draft, unsent, when another chat is open as it arrives', async () => {
        startDictation({ status: 'ready' });
        const first = newChat();
        const second = newChat();

        await render(first);
        await settle();
        await press('Dictate');
        await press('Stop and send');
        await render(second);
        await settle();
        await answerWith('Spoken words');

        expect(messageOf(draftOf(first.id))).toBe('Spoken words');
        expect(messageOf(draftOf(second.id))).toBe('');
        expect(sent()).toHaveLength(0);
        expect(notify).toHaveBeenCalledWith({ tone: 'info', message: KEPT_UNSENT });
    });

    it("drops its text when the chat's box is open but cannot take it", async () => {
        startDictation({ status: 'ready' });
        const chat = newChat();

        await render(chat);
        await settle();
        await dictateUntilTranscribing();
        await render(chat, { hidden: true });
        await answerWith('Spoken words');

        expect(messageOf(draftOf(chat.id))).toBe('');
        expect(notify).toHaveBeenCalledWith({ tone: 'info', message: DISCARDED });
    });
});

describe('a failed transcription', () => {
    it('focuses Dismiss, and Escape dismisses it', async () => {
        startDictation({ status: 'ready' });
        const chat = newChat();

        await render(chat);
        await settle();
        await dictateUntilTranscribing();
        await act(async () => answer!.reject(new Error('Speech recognition failed: bad model')));
        await settle();

        expect(container.textContent).toContain('Speech recognition failed: bad model');
        expect(document.activeElement).toBe(button('Dismiss'));

        // One Escape dismisses it, even while the focused Dismiss shows its tooltip.
        await act(async () => {
            field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });

        expect(dictation.phase.kind).toBe('idle');
        // The test build has no observing plugin: the box is drawn again by hand.
        await render(chat);
        await settle();
        expect(button('Dismiss')).toBeNull();
        expect(button('Dictate')).not.toBeNull();
    });
});

describe('the microphone is turned off', () => {
    it('by Escape while recording', async () => {
        startDictation({ status: 'ready' });
        await render(newChat());
        await settle();
        await press('Dictate');

        // One Escape cancels, even while the focused Stop shows its tooltip.
        await act(async () => {
            field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });

        await settle();
        expect(recording!.cancel).toHaveBeenCalledOnce();
        expect(button('Stop and add to draft')).toBeNull();
        expect(dictation.phase.kind).toBe('idle');
        expect(controlsShown()).toBe(true);
    });

    it('by Cancel while recording, with nothing added', async () => {
        startDictation({ status: 'ready' });
        const chat = newChat();

        await render(chat);
        await settle();
        await press('Dictate');
        await press('Cancel dictation');

        expect(recording!.cancel).toHaveBeenCalledOnce();
        expect(recording!.stop).not.toHaveBeenCalled();
        expect(answer).toBeUndefined();
        expect(messageOf(draftOf(chat.id))).toBe('');
    });

    it('when the chat is deleted while it records elsewhere', async () => {
        startDictation({ status: 'ready' });
        const first = newChat();

        await render(first);
        await settle();
        await press('Dictate');
        await render(newChat());
        chats.delete(first.id);
        // The recording's clock looks every 250 ms.
        await act(async () => new Promise(resolve => setTimeout(resolve, 300)));

        expect(recording!.cancel).toHaveBeenCalledOnce();
        expect(dictation.phase.kind).toBe('idle');
    });
});
