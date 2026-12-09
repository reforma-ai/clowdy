// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { type RootStore, RootStoreProvider } from '../../../stores';
import { Composer } from '../Composer';
import { draftOf, messageOf } from '../composerDrafts';
import { modelStore } from '../modelTestKit';
import { DISCARDED, type DictationNote, dictation } from './dictationStore';

import type { Chat } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { SpeechBridge, SpeechModelStatus, SpeechState } from '../../../../shared/speech';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The microphone of the real message box, over a speech bridge and a recorder in memory: where the text lands, and that nothing is sent. */

const MODEL = {
    id: 'm',
    name: 'Parakeet TDT 0.6B v3',
    credit: 'NVIDIA, CC BY 4.0',
    url: 'https://example.com',
    size: 670_000_000,
};

const transport = {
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

async function render(chat: Chat, props: { hidden?: boolean } = {}) {
    shown = { chat, props };
    const store = {
        command,
        transport,
        skillsRevision: 0,
        selectedProject: { project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] }, taskList: [] },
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
    expect(button('Stop dictation')).not.toBeNull();
    await press('Stop dictation');
    expect(answer).toBeDefined();
}

async function answerWith(text: string) {
    await act(async () => answer!.resolve(text));
    await settle();
}

beforeEach(() => {
    command = vi.fn(async () => ({ ok: true, requestId: 'request-1', data: {} }));
    answer = undefined;
    recording = undefined;
    shown = undefined;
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
        await press('Stop dictation');
        type(' please');
        await answerWith('and the footer');

        expect(written()).toBe('Fix the header today please and the footer');
        expect(messageOf(draftOf(chat.id))).toBe('Fix the header today please and the footer');
        expect(command).not.toHaveBeenCalled();
        expect(button('Dictate')).not.toBeNull();
    });

    it('is dropped when the box shows another chat by the time it arrives', async () => {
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
        expect(messageOf(draftOf(first.id))).toBe('First draft');
        expect(notify).toHaveBeenCalledWith({ tone: 'info', message: DISCARDED });
        expect(command).not.toHaveBeenCalled();
    });

    it('is dropped while the box is hidden behind a question', async () => {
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

    it('arrives after cancel is ignored', async () => {
        startDictation({ status: 'ready' });
        const chat = newChat();

        await render(chat);
        await settle();
        await dictateUntilTranscribing();
        await press('Cancel dictation');
        await answerWith('Too late');

        expect(messageOf(draftOf(chat.id))).toBe('');
        expect(button('Dictate')).not.toBeNull();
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

        // The first Escape closes the tooltip the focused Dismiss shows, as every tooltip of the design system does; the next one dismisses.
        for (let times = 0; times < 2; times++)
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

        await act(async () => {
            field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });

        await settle();
        expect(recording!.cancel).toHaveBeenCalledOnce();
        expect(button('Stop dictation')).toBeNull();
        expect(dictation.phase.kind).toBe('idle');
    });

    it('when the box leaves the page', async () => {
        startDictation({ status: 'ready' });
        await render(newChat());
        await settle();
        await press('Dictate');

        act(() => root.unmount());
        root = createRoot(container);

        expect(recording!.cancel).toHaveBeenCalledOnce();
        expect(dictation.phase.kind).toBe('idle');
    });

    it('when the box switches to another chat while recording', async () => {
        startDictation({ status: 'ready' });
        await render(newChat());
        await settle();
        await press('Dictate');
        await render(newChat());

        expect(recording!.cancel).toHaveBeenCalledOnce();
        expect(dictation.phase.kind).toBe('idle');
    });
});
