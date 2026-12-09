import { describe, expect, it, type Mock, vi } from 'vitest';

import {
    SPEECH_BRIDGE_MAX_SECONDS,
    SPEECH_CANCELLED,
    SPEECH_MAX_SECONDS,
    SPEECH_SAMPLE_RATE,
} from '../../../../shared/speech';
import {
    CHAT_GONE,
    DISCARDED,
    Dictation,
    type DictationDelivery,
    type DictationOwner,
    type DictationResult,
    FELL_BACK,
    HIDDEN,
    KEPT_UNSENT,
    MICROPHONE_DENIED,
    NO_MICROPHONE,
    NOTHING_HEARD,
} from './dictationStore';

import type { MicrophoneAccess, SpeechBridge, SpeechModelStatus, SpeechState } from '../../../../shared/speech';
import type { Recording } from './recorder';

const MODEL = { id: 'm', name: 'Model', credit: 'Someone, CC BY 4.0', url: 'https://example.com', size: 1_000_000 };

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });

    return { promise, resolve, reject };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

/** A dictation over a bridge and a recorder in memory, its clock moved by hand. */
function setup(
    options: {
        status?: SpeechModelStatus;
        microphone?: MicrophoneAccess;
        samples?: number;
        device?: string;
        fellBack?: boolean;
        /** What the microphone's tap heard so far: set for live text. */
        heard?: () => Float32Array;
        /** What the tap vouches for on Stop; by default all it heard. */
        drain?: () => Promise<Float32Array | undefined>;
        voiceActivity?: (id: string, samples: Float32Array) => Promise<boolean[]>;
    } = {}
) {
    let state: SpeechState = { model: MODEL, install: options.status ?? { status: 'ready' } };
    const listeners = new Set<(next: SpeechState) => void>();
    const transcriptions: { id: string; samples: Float32Array; answer: ReturnType<typeof deferred<string>> }[] = [];
    const bridge = {
        state: vi.fn(async () => state),
        onChange: (listener: (next: SpeechState) => void) => {
            listeners.add(listener);

            return () => void listeners.delete(listener);
        },
        install: vi.fn(async () => undefined),
        cancelInstall: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
        requestMicrophone: vi.fn(async () => options.microphone ?? 'granted'),
        transcribe: vi.fn((id: string, samples: Float32Array) => {
            const answer = deferred<string>();

            transcriptions.push({ id, samples, answer });

            return answer.promise;
        }),
        voiceActivity: options.voiceActivity,
        closeVoiceActivity: vi.fn(async (_id: string) => undefined),
        cancelTranscription: vi.fn(async (id: string) => {
            transcriptions.find(item => item.id === id)?.answer.reject(new Error(SPEECH_CANCELLED));
        }),
    } satisfies SpeechBridge;
    const recordings: (Recording & { cancel: Mock<() => void>; stop: Mock<() => Promise<Blob>> })[] = [];
    const open = vi.fn(async (_deviceId?: string) => {
        const recording = {
            fellBack: options.fellBack,
            heard: options.heard,
            drain: options.drain ?? (options.heard && (async () => options.heard!())),
            level: () => 0.5,
            stop: vi.fn(async () => new Blob(['clip'])),
            cancel: vi.fn(),
        };

        recordings.push(recording);

        return recording;
    });
    const decode = vi.fn(async () => new Float32Array(options.samples ?? 16_000));
    let now = 0;
    let tick: (() => void) | undefined;
    const notify = vi.fn();
    let ids = 0;
    const dictation = new Dictation();

    dictation.start(bridge, {
        recorder: { open, decode },
        microphone: () => options.device,
        notify,
        now: () => now,
        setInterval: callback => {
            tick = callback;

            return 1;
        },
        clearInterval: () => {
            tick = undefined;
        },
        newId: () => `clip-${++ids}`,
    });

    const owner = (
        key = 'chat-1',
        result: DictationResult = 'inserted',
        extra: Pick<DictationOwner, 'survives' | 'alive'> = {}
    ): DictationOwner & {
        append: Mock<(text: string, delivery: DictationDelivery) => DictationResult>;
        finished: Mock<() => void>;
    } => ({
        instance: {},
        key,
        append: vi.fn((_text: string, _delivery: DictationDelivery) => result),
        finished: vi.fn<() => void>(),
        ...extra,
    });

    return {
        dictation,
        bridge,
        recordings,
        open,
        decode,
        notify,
        transcriptions,
        owner,
        setState: (install: SpeechModelStatus) => {
            state = { model: MODEL, install };
            listeners.forEach(listener => listener(state));
        },
        advance: (ms: number) => {
            now += ms;
            tick?.();
        },
    };
}

describe('model state', () => {
    it('follows the state main sends and offers dictation only where the model can run', async () => {
        const kit = setup({ status: { status: 'missing' } });

        await flush();
        expect(kit.dictation.offered).toBe(true);
        expect(kit.dictation.ready).toBe(false);

        kit.setState({ status: 'downloading', received: 10, total: 100 });
        expect(kit.dictation.state?.install).toEqual({ status: 'downloading', received: 10, total: 100 });

        kit.setState({ status: 'unsupported', detail: 'No runtime' });
        expect(kit.dictation.offered).toBe(false);
    });

    it('offers nothing without a bridge', () => {
        const dictation = new Dictation();

        dictation.start(undefined);
        expect(dictation.offered).toBe(false);
    });

    it('does not record before the model is installed', async () => {
        const kit = setup({ status: { status: 'missing' } });

        await flush();
        expect(await kit.dictation.begin(kit.owner())).toBe(false);
        expect(kit.bridge.requestMicrophone).not.toHaveBeenCalled();
    });

    it('passes install, cancel and remove to main', async () => {
        const kit = setup({ status: { status: 'missing' } });

        kit.dictation.install();
        kit.dictation.cancelInstall();
        kit.dictation.remove();
        expect(kit.bridge.install).toHaveBeenCalledOnce();
        expect(kit.bridge.cancelInstall).toHaveBeenCalledOnce();
        expect(kit.bridge.remove).toHaveBeenCalledOnce();
    });
});

describe('a dictation', () => {
    it('asks for the microphone, records, transcribes and hands the text to its box', async () => {
        const kit = setup();
        const owner = kit.owner();

        await flush();
        const begun = kit.dictation.begin(owner);

        expect(kit.dictation.phaseFor(owner.instance, 'chat-1')).toEqual({ kind: 'permission' });
        expect(await begun).toBe(true);
        expect(kit.bridge.requestMicrophone).toHaveBeenCalledOnce();
        expect(kit.dictation.phase.kind).toBe('recording');

        kit.advance(3_400);
        expect(kit.dictation.elapsed).toBe(3);

        const finished = kit.dictation.finish();

        expect(kit.dictation.phase.kind).toBe('transcribing');
        await flush();
        expect(kit.transcriptions).toHaveLength(1);
        expect(kit.transcriptions[0]!.samples).toHaveLength(16_000);

        kit.transcriptions[0]!.answer.resolve('  Hello there  ');
        await finished;

        expect(owner.append).toHaveBeenCalledWith('Hello there', 'draft');
        expect(owner.finished).toHaveBeenCalledOnce();
        expect(kit.dictation.phase.kind).toBe('idle');
        expect(kit.dictation.owner).toBeUndefined();
        expect(kit.dictation.announcementFor(owner.instance, 'chat-1')).toBe('Dictated text added');
        expect(kit.dictation.announcementFor({}, 'chat-1')).toBe('');
    });

    it('records from the microphone chosen in Settings', async () => {
        const kit = setup({ device: 'usb-mic' });

        await flush();
        expect(await kit.dictation.begin(kit.owner())).toBe(true);

        expect(kit.open).toHaveBeenCalledWith('usb-mic');
        expect(kit.notify).not.toHaveBeenCalled();
    });

    it('says when the chosen microphone is missing and the system default records instead', async () => {
        const kit = setup({ device: 'usb-mic', fellBack: true });

        await flush();
        expect(await kit.dictation.begin(kit.owner())).toBe(true);

        expect(kit.dictation.phase.kind).toBe('recording');
        expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: FELL_BACK });
    });

    it('shows its phase only to the box and the draft it belongs to', async () => {
        const kit = setup();
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);

        expect(kit.dictation.phaseFor(owner.instance, 'chat-1').kind).toBe('recording');
        expect(kit.dictation.phaseFor(owner.instance, 'chat-2').kind).toBe('idle');
        expect(kit.dictation.phaseFor({}, 'chat-1').kind).toBe('idle');
    });

    it('runs one at a time per window', async () => {
        const kit = setup();

        await flush();
        await kit.dictation.begin(kit.owner('chat-1'));

        expect(await kit.dictation.begin(kit.owner('chat-2'))).toBe(false);
        expect(kit.open).toHaveBeenCalledOnce();
    });

    it('says to allow the microphone when the system refuses it, and opens nothing', async () => {
        for (const access of ['denied', 'restricted'] as const) {
            const kit = setup({ microphone: access });

            await flush();
            expect(await kit.dictation.begin(kit.owner())).toBe(false);
            expect(kit.dictation.phase).toEqual({ kind: 'error', message: MICROPHONE_DENIED });
            expect(kit.open).not.toHaveBeenCalled();
        }
    });

    it('says why the microphone did not open', async () => {
        const kit = setup();

        kit.open.mockRejectedValueOnce(Object.assign(new Error('none'), { name: 'NotFoundError' }));
        await flush();
        await kit.dictation.begin(kit.owner());

        expect(kit.dictation.phase).toEqual({ kind: 'error', message: NO_MICROPHONE });

        // Another try is allowed from the error.
        expect(await kit.dictation.begin(kit.owner())).toBe(true);
    });

    it('stops by itself at the limit and transcribes', async () => {
        const kit = setup();

        await flush();
        await kit.dictation.begin(kit.owner());
        kit.advance((SPEECH_MAX_SECONDS - 1) * 1000);
        expect(kit.dictation.phase.kind).toBe('recording');

        kit.advance(1000);
        expect(kit.dictation.phase.kind).toBe('transcribing');
        await flush();
        expect(kit.recordings[0]!.stop).toHaveBeenCalledOnce();
        expect(kit.transcriptions).toHaveLength(1);
    });

    it('records for five minutes while one call to main still takes two', () => {
        expect(SPEECH_MAX_SECONDS).toBe(300);
        expect(SPEECH_BRIDGE_MAX_SECONDS).toBe(120);
    });

    it('never transcribes more than the limit, even when the stop came late', async () => {
        const kit = setup({ samples: (SPEECH_MAX_SECONDS + 5) * SPEECH_SAMPLE_RATE });

        await flush();
        await kit.dictation.begin(kit.owner());
        void kit.dictation.finish();

        for (let index = 0; index < 3; index++) {
            await flush();
            kit.transcriptions[index]!.answer.resolve(`part ${index}`);
        }

        await flush();
        const sent = kit.transcriptions.reduce((total, item) => total + item.samples.length, 0);

        expect(kit.transcriptions).toHaveLength(3);
        expect(sent).toBe(SPEECH_MAX_SECONDS * SPEECH_SAMPLE_RATE);
    });

    it('notes an empty transcript and leaves the draft alone', async () => {
        const kit = setup();
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);
        const finished = kit.dictation.finish();

        await flush();
        kit.transcriptions[0]!.answer.resolve('');
        await finished;

        expect(owner.append).not.toHaveBeenCalled();
        expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: NOTHING_HEARD });
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('does not send an empty clip', async () => {
        const kit = setup({ samples: 0 });
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);
        await kit.dictation.finish();

        expect(kit.bridge.transcribe).not.toHaveBeenCalled();
        expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: NOTHING_HEARD });
    });

    it('says the text was discarded when its box cannot take it', async () => {
        const kit = setup();
        const owner = kit.owner('chat-1', 'discarded');

        await flush();
        await kit.dictation.begin(owner);
        const finished = kit.dictation.finish();

        await flush();
        kit.transcriptions[0]!.answer.resolve('Hello');
        await finished;

        expect(owner.append).toHaveBeenCalledWith('Hello', 'draft');
        expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: DISCARDED });
    });

    it('sends the text when Send stopped it', async () => {
        const kit = setup();
        const owner = kit.owner('chat-1', 'sent');

        await flush();
        await kit.dictation.begin(owner);
        const finished = kit.dictation.finish('send');

        expect(kit.dictation.phase).toEqual({ kind: 'transcribing', delivery: 'send' });
        await flush();
        kit.transcriptions[0]!.answer.resolve('Ship it');
        await finished;

        expect(owner.append).toHaveBeenCalledWith('Ship it', 'send');
        expect(kit.dictation.announcementFor(owner.instance, 'chat-1')).toBe('Dictated text added for sending');
        expect(kit.notify).not.toHaveBeenCalled();
    });

    it('says when a message to send could only be kept in its draft', async () => {
        const kit = setup();
        const owner = kit.owner('chat-1', 'kept', { survives: true });

        await flush();
        await kit.dictation.begin(owner);
        const finished = kit.dictation.finish('send');

        await flush();
        kit.transcriptions[0]!.answer.resolve('Ship it');
        await finished;

        expect(owner.append).toHaveBeenCalledWith('Ship it', 'send');
        expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: KEPT_UNSENT });
    });

    it('shows a recognizer failure as an error', async () => {
        const kit = setup();

        await flush();
        await kit.dictation.begin(kit.owner());
        const finished = kit.dictation.finish();

        await flush();
        kit.transcriptions[0]!.answer.reject(new Error('The model is not installed'));
        await finished;

        expect(kit.dictation.phase).toEqual({ kind: 'error', message: 'The model is not installed' });
    });
});

describe('a recording longer than one call', () => {
    /** Loud everywhere except a short quiet place every `every` seconds. */
    const speech = (seconds: number, every = 117) =>
        new Float32Array(seconds * SPEECH_SAMPLE_RATE).map((_, index) =>
            (index / SPEECH_SAMPLE_RATE) % every < 0.3 ? 0 : 0.5 * Math.sin(index)
        );

    async function long(seconds = 290) {
        const kit = setup();
        const owner = kit.owner();

        kit.decode.mockResolvedValueOnce(speech(seconds));
        await flush();
        await kit.dictation.begin(owner);

        return { kit, owner, finished: kit.dictation.finish() };
    }

    it('sends clips no longer than main takes, one after another, and adds their text once, in order', async () => {
        const { kit, owner, finished } = await long();

        await flush();
        expect(kit.transcriptions).toHaveLength(1);

        kit.transcriptions[0]!.answer.resolve(' one ');
        await flush();
        expect(kit.transcriptions).toHaveLength(2);
        expect(owner.append).not.toHaveBeenCalled();
        expect(kit.dictation.phase.kind).toBe('transcribing');

        kit.transcriptions[1]!.answer.resolve('');
        await flush();
        kit.transcriptions[2]!.answer.resolve('three');
        await finished;

        const lengths = kit.transcriptions.map(item => item.samples.length);

        expect(kit.transcriptions).toHaveLength(3);
        expect(lengths.every(length => length > 0 && length <= SPEECH_BRIDGE_MAX_SECONDS * SPEECH_SAMPLE_RATE)).toBe(
            true
        );
        expect(lengths.reduce((total, length) => total + length, 0)).toBe(290 * SPEECH_SAMPLE_RATE);
        // Cut at the quiet place before the limit, not at the limit itself.
        expect(lengths[0]! / SPEECH_SAMPLE_RATE).toBeGreaterThanOrEqual(117);
        expect(lengths[0]! / SPEECH_SAMPLE_RATE).toBeLessThanOrEqual(117.3);
        // Each clip is a copy of its own, not a view of the whole recording.
        expect(kit.transcriptions.every(item => item.samples.buffer.byteLength === item.samples.byteLength)).toBe(true);
        expect(new Set(kit.transcriptions.map(item => item.id)).size).toBe(3);
        expect(owner.append).toHaveBeenCalledOnce();
        expect(owner.append).toHaveBeenCalledWith('one three', 'draft');
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('cancelled during a later clip, drops that clip, sends no more and adds nothing', async () => {
        const { kit, owner, finished } = await long();

        await flush();
        kit.transcriptions[0]!.answer.resolve('one');
        await flush();
        kit.dictation.cancel();
        await finished;
        await flush();

        expect(kit.bridge.cancelTranscription).toHaveBeenCalledWith(kit.transcriptions[1]!.id);
        expect(kit.transcriptions).toHaveLength(2);
        expect(owner.append).not.toHaveBeenCalled();
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('cancelled while a clip is answered, sends no more even when a new dictation begins', async () => {
        const { kit, owner, finished } = await long();

        await flush();
        kit.dictation.cancel();
        kit.transcriptions[0]!.answer.resolve('one');

        const next = kit.owner('chat-2');

        await kit.dictation.begin(next);
        await finished;
        await flush();

        expect(kit.transcriptions).toHaveLength(1);
        expect(owner.append).not.toHaveBeenCalled();
        expect(kit.dictation.phase.kind).toBe('recording');
        expect(kit.dictation.owner).toBe(next);
    });

    it('fails whole when a later clip fails, and adds nothing', async () => {
        const { kit, owner, finished } = await long();

        await flush();
        kit.transcriptions[0]!.answer.resolve('one');
        await flush();
        kit.transcriptions[1]!.answer.reject(new Error('Invalid recording'));
        await finished;

        expect(kit.transcriptions).toHaveLength(2);
        expect(owner.append).not.toHaveBeenCalled();
        expect(kit.dictation.phase).toEqual({ kind: 'error', message: 'Invalid recording' });
    });
});

describe('cancel', () => {
    it('drops the audio of a recording and turns the microphone off', async () => {
        const kit = setup();
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);
        kit.dictation.cancel();

        expect(kit.recordings[0]!.cancel).toHaveBeenCalledOnce();
        expect(kit.recordings[0]!.stop).not.toHaveBeenCalled();
        expect(kit.bridge.transcribe).not.toHaveBeenCalled();
        expect(kit.dictation.phase.kind).toBe('idle');
        expect(owner.finished).toHaveBeenCalledOnce();

        // The clock no longer runs.
        kit.advance(SPEECH_MAX_SECONDS * 1000);
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('while asking for the microphone closes the recording that opens afterwards', async () => {
        const kit = setup();
        const access = deferred<MicrophoneAccess>();

        kit.bridge.requestMicrophone.mockReturnValueOnce(access.promise);
        await flush();
        const begun = kit.dictation.begin(kit.owner());

        kit.dictation.cancel();
        access.resolve('granted');

        expect(await begun).toBe(false);
        expect(kit.open).not.toHaveBeenCalled();
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('while the microphone opens closes it as soon as it is open', async () => {
        const kit = setup();
        const opened = deferred<Recording>();
        const recording = { level: () => 0, stop: vi.fn(), cancel: vi.fn() };

        kit.open.mockReturnValueOnce(opened.promise as never);
        await flush();
        const begun = kit.dictation.begin(kit.owner());

        await flush();
        kit.dictation.cancel();
        opened.resolve(recording);

        expect(await begun).toBe(false);
        expect(recording.cancel).toHaveBeenCalledOnce();
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('during transcription asks main to drop the clip and ignores its answer', async () => {
        const kit = setup();
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);
        const finished = kit.dictation.finish();

        await flush();
        kit.dictation.cancel();

        expect(kit.bridge.cancelTranscription).toHaveBeenCalledWith('clip-1');
        await finished;
        expect(kit.dictation.phase.kind).toBe('idle');
        expect(owner.append).not.toHaveBeenCalled();
        expect(kit.notify).not.toHaveBeenCalled();
    });

    it('ignores a late result that comes after cancel, even when a new dictation runs', async () => {
        const kit = setup();
        const first = kit.owner();

        kit.bridge.cancelTranscription.mockImplementation(async () => undefined);
        await flush();
        await kit.dictation.begin(first);
        const finished = kit.dictation.finish();

        await flush();
        kit.dictation.cancel();

        const second = kit.owner('chat-2');

        await kit.dictation.begin(second);
        kit.transcriptions[0]!.answer.resolve('Too late');
        await finished;

        expect(first.append).not.toHaveBeenCalled();
        expect(second.append).not.toHaveBeenCalled();
        expect(kit.dictation.phaseFor(second.instance, 'chat-2').kind).toBe('recording');
    });

    it('while decoding drops the clip before it reaches main', async () => {
        const kit = setup();
        const decoding = deferred<Float32Array>();

        kit.decode.mockReturnValueOnce(decoding.promise as never);
        await flush();
        await kit.dictation.begin(kit.owner());
        const finished = kit.dictation.finish();

        await flush();
        kit.dictation.cancel();
        decoding.resolve(new Float32Array(16_000));
        await finished;

        expect(kit.bridge.transcribe).not.toHaveBeenCalled();
    });
});

describe('the window', () => {
    it('hiding it turns the microphone off', async () => {
        const target = new EventTarget() as EventTarget & { visibilityState: string };

        target.visibilityState = 'visible';
        vi.stubGlobal('document', target);

        try {
            const kit = setup();
            const owner = kit.owner();

            await flush();
            await kit.dictation.begin(owner);
            target.visibilityState = 'hidden';
            target.dispatchEvent(new Event('visibilitychange'));
            expect(kit.recordings[0]!.cancel).toHaveBeenCalledOnce();
            expect(kit.dictation.phase.kind).toBe('idle');
            expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: HIDDEN });
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('the box', () => {
    it('leaving the page ends its dictation', async () => {
        const kit = setup();
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);
        kit.dictation.release({});
        expect(kit.dictation.phase.kind).toBe('recording');

        kit.dictation.release(owner.instance);
        expect(kit.recordings[0]!.cancel).toHaveBeenCalledOnce();
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('showing another draft stops a recording', async () => {
        const kit = setup();
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);
        kit.dictation.keyChanged(owner.instance, 'chat-1');
        expect(kit.dictation.phase.kind).toBe('recording');

        kit.dictation.keyChanged(owner.instance, 'chat-2');
        expect(kit.recordings[0]!.cancel).toHaveBeenCalledOnce();
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('showing another draft lets a transcription finish, and the box decides on the text', async () => {
        const kit = setup();
        const owner = kit.owner('chat-1', 'discarded');

        await flush();
        await kit.dictation.begin(owner);
        const finished = kit.dictation.finish();

        await flush();
        kit.dictation.keyChanged(owner.instance, 'chat-2');
        expect(kit.dictation.phase.kind).toBe('transcribing');

        kit.transcriptions[0]!.answer.resolve('Hello');
        await finished;
        expect(owner.append).toHaveBeenCalledWith('Hello', 'draft');
        expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: DISCARDED });
    });
});

describe("a chat's draft", () => {
    it('keeps recording when its box leaves the page or shows another chat', async () => {
        const kit = setup();
        const owner = kit.owner('chat-1', 'inserted', { survives: true });

        await flush();
        await kit.dictation.begin(owner);
        kit.dictation.keyChanged(owner.instance, 'chat-2');
        kit.dictation.release(owner.instance);

        expect(kit.recordings[0]!.cancel).not.toHaveBeenCalled();
        expect(kit.dictation.phase.kind).toBe('recording');
        expect(kit.dictation.dictatingDraft).toBe('chat-1');
    });

    it('shows its phase to any box that shows the chat again, and to no other draft', async () => {
        const kit = setup();
        const owner = kit.owner('chat-1', 'inserted', { survives: true });
        const other = {};

        await flush();
        await kit.dictation.begin(owner);

        expect(kit.dictation.phaseFor(other, 'chat-1').kind).toBe('recording');
        expect(kit.dictation.phaseFor(other, 'chat-2').kind).toBe('idle');
        expect(kit.dictation.announcementFor(other, 'chat-1')).toBe('Recording');
        expect(kit.dictation.announcementFor(other, 'chat-2')).toBe('');
    });

    it('is not marked on a row when the draft lives only in its box', async () => {
        const kit = setup();

        await flush();
        await kit.dictation.begin(kit.owner('@new-chat:p'));

        expect(kit.dictation.dictatingDraft).toBeUndefined();
    });

    it('stops recording when its chat is deleted', async () => {
        const kit = setup();
        let alive = true;
        const owner = kit.owner('chat-1', 'inserted', { survives: true, alive: () => alive });

        await flush();
        await kit.dictation.begin(owner);
        kit.advance(250);
        expect(kit.dictation.phase.kind).toBe('recording');

        alive = false;
        kit.advance(250);

        expect(kit.recordings[0]!.cancel).toHaveBeenCalledOnce();
        expect(kit.dictation.phase.kind).toBe('idle');
        expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: CHAT_GONE });
    });

    it('drops the text of a chat deleted during the transcription', async () => {
        const kit = setup();
        let alive = true;
        const owner = kit.owner('chat-1', 'inserted', { survives: true, alive: () => alive });

        await flush();
        await kit.dictation.begin(owner);
        const finished = kit.dictation.finish();

        await flush();
        alive = false;
        kit.transcriptions[0]!.answer.resolve('Hello');
        await finished;

        expect(owner.append).not.toHaveBeenCalled();
        expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: DISCARDED });
    });

    it('closes an error when its box leaves the page', async () => {
        const kit = setup({ microphone: 'denied' });
        const owner = kit.owner('chat-1', 'inserted', { survives: true });

        await flush();
        await kit.dictation.begin(owner);
        expect(kit.dictation.phase.kind).toBe('error');

        kit.dictation.release(owner.instance);
        expect(kit.dictation.phase.kind).toBe('idle');
    });
});

describe('live text', () => {
    /** A recording whose tap has heard `seconds` so far, moved by hand. */
    function live() {
        let heard = new Float32Array();
        const kit = setup({ heard: () => heard });

        return {
            ...kit,
            hear: (seconds: number) => {
                heard = new Float32Array(Math.round(seconds * SPEECH_SAMPLE_RATE)).fill(0.1);
            },
        };
    }

    async function recording(kit: ReturnType<typeof live>, key = 'chat-1') {
        const owner = kit.owner(key);

        await flush();
        await kit.dictation.begin(owner);

        return owner;
    }

    it('decodes what was heard, one decode at a time, and shows it only in the box of its draft', async () => {
        const kit = live();
        const owner = await recording(kit);

        kit.hear(0.5);
        kit.advance(250);
        expect(kit.transcriptions).toHaveLength(0);

        kit.hear(1.5);
        kit.advance(250);
        expect(kit.transcriptions).toHaveLength(1);
        expect(kit.transcriptions[0]!.samples.length).toBe(1.5 * SPEECH_SAMPLE_RATE);

        // Busy: more audio waits for the answer.
        kit.hear(4);
        kit.advance(250);
        expect(kit.transcriptions).toHaveLength(1);

        kit.transcriptions[0]!.answer.resolve(' hello ');
        await flush();
        expect(kit.dictation.provisionalFor(owner.instance, 'chat-1')).toBe('hello');
        expect(kit.dictation.provisionalFor({}, 'chat-1')).toBe('');
        expect(kit.dictation.provisionalFor(owner.instance, 'chat-2')).toBe('');
        expect(owner.append).not.toHaveBeenCalled();

        // A rest after each decode, then the next one takes everything heard.
        kit.advance(250);
        expect(kit.transcriptions).toHaveLength(1);
        kit.advance(500);
        expect(kit.transcriptions).toHaveLength(2);
        expect(kit.transcriptions[1]!.samples.length).toBe(4 * SPEECH_SAMPLE_RATE);
    });

    it('freezes the start of a long recording so each decode stays bounded', async () => {
        const kit = live();

        await recording(kit);
        kit.hear(20);
        kit.advance(250);
        expect(kit.transcriptions[0]!.samples.length).toBeLessThanOrEqual(15 * SPEECH_SAMPLE_RATE);

        kit.transcriptions[0]!.answer.resolve('first part');
        await flush();
        kit.advance(1000);
        expect(kit.transcriptions[1]!.samples.length).toBeLessThanOrEqual(9 * SPEECH_SAMPLE_RATE);

        kit.transcriptions[1]!.answer.resolve('second part');
        await flush();
        expect(kit.dictation.provisional).toBe('first part second part');
    });

    it('takes the decode under way on Stop instead of decoding again, and delivers at once when it heard everything', async () => {
        const kit = live();
        const owner = await recording(kit);

        kit.hear(2);
        kit.advance(250);
        kit.transcriptions[0]!.answer.resolve('early words');
        await flush();
        kit.hear(4);
        kit.advance(1000);
        expect(kit.transcriptions).toHaveLength(2);

        const finished = kit.dictation.finish('draft');

        await flush();
        // No clip is decoded and nothing is sent again while the live decode is under way; it is not cancelled.
        expect(kit.transcriptions).toHaveLength(2);
        expect(kit.decode).not.toHaveBeenCalled();
        expect(kit.dictation.provisional).toBe('early words');
        expect(kit.bridge.cancelTranscription).not.toHaveBeenCalled();
        expect(kit.recordings[0]!.stop).toHaveBeenCalled();

        kit.transcriptions[1]!.answer.resolve('early words and the rest');
        await finished;
        expect(kit.transcriptions).toHaveLength(2);
        expect(owner.append).toHaveBeenCalledExactlyOnceWith('early words and the rest', 'draft');
        expect(kit.dictation.provisional).toBe('');
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('decodes on Stop only the audio no live decode heard to its end', async () => {
        const kit = live();
        const owner = await recording(kit);

        kit.hear(2);
        kit.advance(250);
        kit.transcriptions[0]!.answer.resolve('early words');
        await flush();
        kit.hear(2.6);

        const finished = kit.dictation.finish('send');

        await flush();
        expect(kit.transcriptions).toHaveLength(2);
        // Without a detector the tail after the last frozen place is decoded whole: here all 2.6 s, once.
        expect(kit.transcriptions[1]!.samples.length).toBe(2.6 * SPEECH_SAMPLE_RATE);
        expect(owner.append).not.toHaveBeenCalled();

        kit.transcriptions[1]!.answer.resolve('early words and more');
        await finished;
        expect(owner.append).toHaveBeenCalledExactlyOnceWith('early words and more', 'send');
        expect(kit.decode).not.toHaveBeenCalled();
    });

    it('transcribes the whole clip when the tap cannot vouch for every word', async () => {
        let heard = new Float32Array();
        const kit = setup({ heard: () => heard, drain: async () => undefined });
        const owner = await recording(kit as ReturnType<typeof live>);

        heard = new Float32Array(2 * SPEECH_SAMPLE_RATE);
        kit.advance(250);
        kit.transcriptions[0]!.answer.resolve('early words');
        await flush();

        const finished = kit.dictation.finish('draft');

        await flush();
        expect(kit.decode).toHaveBeenCalledOnce();
        expect(kit.transcriptions[1]!.samples.length).toBe(SPEECH_SAMPLE_RATE);
        kit.transcriptions[1]!.answer.resolve('the whole clip');
        await finished;
        expect(owner.append).toHaveBeenCalledWith('the whole clip', 'draft');
    });

    it('drops the live text on Cancel and ignores an answer for the cancelled recording', async () => {
        const kit = live();
        const owner = await recording(kit);

        kit.hear(2);
        kit.advance(250);
        kit.transcriptions[0]!.answer.resolve('first');
        await flush();
        kit.hear(4);
        kit.advance(1000);

        kit.dictation.cancel();
        expect(kit.dictation.provisional).toBe('');

        // A new recording right away: the old answer must not show in it.
        const next = await recording(kit, 'chat-2');

        kit.transcriptions[1]!.answer.resolve('stale words');
        await flush();
        expect(kit.dictation.provisional).toBe('');
        expect(kit.dictation.provisionalFor(next.instance, 'chat-2')).toBe('');
        expect(owner.append).not.toHaveBeenCalled();
    });

    it('turns live text off after a failed decode and still transcribes the whole recording', async () => {
        const kit = live();
        const owner = await recording(kit);

        kit.hear(2);
        kit.advance(250);
        kit.transcriptions[0]!.answer.reject(new Error('Speech recognition failed: boom'));
        await flush();
        kit.hear(5);
        kit.advance(2000);
        expect(kit.transcriptions).toHaveLength(1);
        expect(kit.dictation.phase.kind).toBe('recording');

        const finished = kit.dictation.finish('draft');

        await flush();
        kit.transcriptions[1]!.answer.resolve('final');
        await finished;
        expect(owner.append).toHaveBeenCalledWith('final', 'draft');
    });

    it('keeps the final-only path when the recorder has no tap', async () => {
        const kit = setup();

        await flush();
        expect(await kit.dictation.begin(kit.owner())).toBe(true);
        kit.advance(5000);
        expect(kit.transcriptions).toHaveLength(0);
    });
});

describe('speech activity lifecycle', () => {
    it('catches up speech detection before decoding a stale preview', async () => {
        const kit = setup({
            heard: () => new Float32Array(32768),
            voiceActivity: async (_id, samples) => Array(samples.length / 512).fill(true),
        });
        await flush();
        await kit.dictation.begin(kit.owner());
        kit.advance(250);
        await flush();
        expect(kit.transcriptions).toHaveLength(0);
        kit.advance(250);
        await flush();
        expect(kit.transcriptions).toHaveLength(1);
        expect(kit.transcriptions[0]!.samples.length).toBe(32768);
        kit.dictation.cancel();
    });

    it('drops a detector answer after cancellation and closes its session', async () => {
        const activity = deferred<boolean[]>();
        const voiceActivity = vi.fn((_id: string, _samples: Float32Array) => activity.promise);
        const kit = setup({ heard: () => new Float32Array(16384), voiceActivity });
        await flush();
        await kit.dictation.begin(kit.owner());
        kit.advance(250);
        kit.dictation.cancel();
        activity.resolve(Array(32).fill(true));
        await flush();
        expect(kit.transcriptions).toHaveLength(0);
        expect(kit.dictation.provisional).toBe('');
        expect(kit.bridge.closeVoiceActivity).toHaveBeenCalledWith(voiceActivity.mock.calls[0]![0]);
    });

    it('releases a failed detector and still delivers the full recording on Stop', async () => {
        const kit = setup({
            heard: () => new Float32Array(16384),
            voiceActivity: async () => {
                throw new Error('Detector unavailable');
            },
        });
        await flush();
        const owner = kit.owner();
        await kit.dictation.begin(owner);
        kit.advance(250);
        await flush();
        expect(kit.bridge.closeVoiceActivity).toHaveBeenCalledOnce();
        kit.advance(2000);
        expect(kit.transcriptions).toHaveLength(0);
        const finished = kit.dictation.finish();
        await flush();
        kit.transcriptions[0]!.answer.resolve('the full recording');
        await finished;
        expect(owner.append).toHaveBeenCalledWith('the full recording', 'draft');
    });
});

describe('finishing from the speech regions', () => {
    /**
     * A recording with the detector: phrase `k` is heard as samples of `k / 10`, silence as zeros. The detector calls a frame speech when it is
     * loud; a decode answers `phrase<k>` for each phrase it heard, so a test sees which phrases each decode took.
     */
    function regions(options: { detector?: (samples: Float32Array) => Promise<boolean[]> } = {}) {
        let heard = new Float32Array();
        const detect = async (samples: Float32Array) => {
            const decisions: boolean[] = [];

            for (let at = 0; at < samples.length; at += 512)
                decisions.push(samples.subarray(at, at + 512).some(value => Math.abs(value) > 0.05));

            return decisions;
        };
        const voiceActivity = vi.fn((_id: string, samples: Float32Array) => (options.detector ?? detect)(samples));
        const kit = setup({ heard: () => heard, voiceActivity });
        const append = (seconds: number, value: number) => {
            const next = new Float32Array(heard.length + Math.round(seconds * SPEECH_SAMPLE_RATE));

            next.set(heard);
            next.fill(value, heard.length);
            heard = next;
        };
        let answered = 0;
        /** The most decodes that waited for an answer at once. */
        let waiting = 0;
        const answer = async () => {
            for (; answered < kit.transcriptions.length; answered++) {
                waiting = Math.max(waiting, kit.transcriptions.length - answered);
                const { samples, answer: reply } = kit.transcriptions[answered]!;
                const phrases = [...new Set(Array.from(samples, value => Math.round(value * 10)))].filter(Boolean);

                reply.resolve(phrases.map(phrase => `phrase${phrase}`).join(' '));
                await flush();
            }
        };

        return {
            ...kit,
            voiceActivity,
            detect,
            say: (phrase: number, seconds: number) => append(seconds, phrase / 10),
            pause: (seconds: number) => append(seconds, 0),
            heardLength: () => heard.length,
            waiting: () => waiting,
            answer,
            /** Records for `ms`: ticks, detector answers, and every decode answered as it comes. */
            run: async (ms: number) => {
                for (let left = ms; left > 0; left -= 250) {
                    kit.advance(250);
                    await flush();
                    await answer();
                }
            },
        };
    }

    async function begin(kit: ReturnType<typeof regions>) {
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);

        return owner;
    }

    it('delivers phrases the live text froze at once, with no decode on Stop', async () => {
        const kit = regions();
        const owner = await begin(kit);

        kit.say(1, 2);
        kit.pause(2);
        await kit.run(5000);
        expect(kit.dictation.provisional).toBe('phrase1');

        const decodes = kit.transcriptions.length;

        await kit.dictation.finish('send');
        expect(kit.transcriptions).toHaveLength(decodes);
        expect(kit.decode).not.toHaveBeenCalled();
        expect(owner.append).toHaveBeenCalledExactlyOnceWith('phrase1', 'send');
        expect(kit.bridge.closeVoiceActivity).toHaveBeenCalled();
    });

    it('decodes on Stop only the phrase under way, and runs the detector to the end of what was heard', async () => {
        const kit = regions();
        const owner = await begin(kit);

        kit.say(1, 2);
        kit.pause(2);
        kit.say(2, 1.5);
        await kit.run(6000);
        // The last words came after the detector's last look: Stop must not lose them.
        kit.say(3, 0.7);

        const decodes = kit.transcriptions.length;
        const finished = kit.dictation.finish('draft');

        await flush();
        await flush();
        expect(kit.transcriptions).toHaveLength(decodes + 1);

        const last = kit.transcriptions[decodes]!.samples;

        // From the second phrase's start to the end of the recording, the first phrase not again.
        expect(last.includes(Math.fround(0.1))).toBe(false);
        expect(last.includes(Math.fround(0.2))).toBe(true);
        expect(last[last.length - 1]).toBe(Math.fround(0.3));
        // The phrase with its pre-roll of about 0.4 s, nothing before.
        expect(last.length).toBeLessThanOrEqual(2.2 * SPEECH_SAMPLE_RATE + 512 * 12);

        await kit.answer();
        await finished;
        expect(kit.transcriptions).toHaveLength(decodes + 1);
        expect(owner.append).toHaveBeenCalledExactlyOnceWith('phrase1 phrase2 phrase3', 'draft');
        expect(kit.decode).not.toHaveBeenCalled();
    });

    it('decodes nothing for a silent recording and says nothing was heard', async () => {
        const kit = regions();
        const owner = await begin(kit);

        kit.pause(3);
        await kit.run(1000);
        await kit.dictation.finish('draft');
        expect(kit.transcriptions).toHaveLength(0);
        expect(kit.decode).not.toHaveBeenCalled();
        expect(owner.append).not.toHaveBeenCalled();
        expect(kit.notify).toHaveBeenCalledWith({ tone: 'info', message: NOTHING_HEARD });
        expect(kit.dictation.phase.kind).toBe('idle');
    });

    it('takes a detector answer under way on Stop instead of asking again', async () => {
        const first = deferred<boolean[]>();
        let calls = 0;
        let detect: (samples: Float32Array) => Promise<boolean[]> = async () => [];
        const kit = regions({ detector: samples => (++calls === 1 ? first.promise : detect(samples)) });

        detect = kit.detect;

        const owner = await begin(kit);

        kit.say(1, 1);
        kit.advance(250);
        expect(kit.voiceActivity).toHaveBeenCalledOnce();

        const finished = kit.dictation.finish('draft');

        await flush();
        expect(kit.voiceActivity).toHaveBeenCalledOnce();

        // 31 whole frames of the first second were being looked at.
        first.resolve(Array(31).fill(true));
        await flush();
        await flush();

        // Then only the rest, from where that batch ended, its last frame padded with silence; the batch's answer started no live decode.
        expect(kit.voiceActivity).toHaveBeenCalledTimes(2);
        expect(kit.voiceActivity.mock.calls[1]![1]).toHaveLength(512);
        expect(kit.transcriptions).toHaveLength(1);
        expect(kit.transcriptions[0]!.samples).toHaveLength(16_000);
        await kit.answer();
        await finished;
        expect(owner.append).toHaveBeenCalledExactlyOnceWith('phrase1', 'draft');
    });

    it('cancels the decode of the phrase under way and adds nothing', async () => {
        const kit = regions();
        const owner = await begin(kit);

        kit.say(1, 1);

        const finished = kit.dictation.finish('send');

        await flush();
        await flush();
        expect(kit.transcriptions).toHaveLength(1);

        kit.dictation.cancel();
        await finished;
        expect(kit.bridge.cancelTranscription).toHaveBeenCalledWith(kit.transcriptions[0]!.id);
        expect(owner.append).not.toHaveBeenCalled();
        expect(kit.decode).not.toHaveBeenCalled();
        expect(kit.dictation.phase.kind).toBe('idle');
        expect(kit.dictation.provisional).toBe('');
    });

    it('turns the microphone off when cancelled while the tap catches up', async () => {
        const drained = deferred<Float32Array | undefined>();
        const kit = setup({ heard: () => new Float32Array(16_000), drain: () => drained.promise });
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);

        const finished = kit.dictation.finish('draft');

        kit.dictation.cancel();
        expect(kit.recordings[0]!.cancel).toHaveBeenCalled();
        drained.resolve(new Float32Array(16_000));
        await finished;
        expect(kit.transcriptions).toHaveLength(0);
        expect(kit.recordings[0]!.stop).not.toHaveBeenCalled();
        expect(owner.append).not.toHaveBeenCalled();
    });

    it('transcribes the whole clip when the detector fails on Stop', async () => {
        let calls = 0;
        let detect: (samples: Float32Array) => Promise<boolean[]> = async () => [];
        const kit = regions({
            detector: samples => (++calls > 1 ? Promise.reject(new Error('Detector gone')) : detect(samples)),
        });

        detect = kit.detect;

        const owner = await begin(kit);

        kit.say(1, 1.5);
        kit.advance(250);
        await flush();

        const finished = kit.dictation.finish('draft');

        await flush();
        await flush();
        expect(kit.decode).toHaveBeenCalledOnce();

        const clip = kit.transcriptions.at(-1)!;

        expect(clip.samples).toHaveLength(SPEECH_SAMPLE_RATE);
        clip.answer.resolve('the whole clip');
        await finished;
        expect(owner.append).toHaveBeenCalledExactlyOnceWith('the whole clip', 'draft');
    });

    it('finishes long speech with bounded calls, one after another', async () => {
        const kit = regions();
        const owner = await begin(kit);

        // Forty seconds without a pause, and Stop before any live decode.
        kit.say(1, 40);

        const finished = kit.dictation.finish('draft');

        for (let round = 0; round < 20; round++) {
            await flush();
            await kit.answer();
        }

        await finished;
        // Never more than one decode waited for an answer.
        expect(kit.waiting()).toBe(1);
        expect(kit.voiceActivity.mock.calls.every(([, samples]) => samples.length <= 16_384)).toBe(true);
        expect(kit.transcriptions.length).toBeGreaterThanOrEqual(3);
        expect(kit.transcriptions.every(({ samples }) => samples.length <= 15 * SPEECH_SAMPLE_RATE)).toBe(true);
        expect(kit.transcriptions.reduce((sum, { samples }) => sum + samples.length, 0)).toBe(kit.heardLength());
        expect(owner.append).toHaveBeenCalledExactlyOnceWith(
            kit.transcriptions.map(() => 'phrase1').join(' '),
            'draft'
        );
    });
});

describe('finishing without the detector', () => {
    it('decodes no more than the longest recording, in bounded parts one after another', async () => {
        const heard = new Float32Array((SPEECH_MAX_SECONDS + 5) * SPEECH_SAMPLE_RATE).fill(0.1);
        const kit = setup({ heard: () => heard });
        const owner = kit.owner();

        await flush();
        await kit.dictation.begin(owner);

        const finished = kit.dictation.finish('draft');
        let total = 0;

        for (let index = 0; index < 40 && kit.dictation.phase.kind === 'transcribing'; index++) {
            await flush();

            const pending = kit.transcriptions.slice(index);

            if (pending.length === 0) break;
            expect(pending).toHaveLength(1);
            expect(pending[0]!.samples.length).toBeLessThanOrEqual(15 * SPEECH_SAMPLE_RATE);
            total += pending[0]!.samples.length;
            pending[0]!.answer.resolve(`part${index + 1}`);
        }

        await finished;
        expect(total).toBe(SPEECH_MAX_SECONDS * SPEECH_SAMPLE_RATE);
        expect(kit.decode).not.toHaveBeenCalled();
        expect(owner.append).toHaveBeenCalledOnce();
        expect(owner.append.mock.calls[0]![0]).toBe(kit.transcriptions.map((_, index) => `part${index + 1}`).join(' '));
    });
});
