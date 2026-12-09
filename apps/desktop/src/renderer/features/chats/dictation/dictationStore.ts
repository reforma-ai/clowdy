import { makeAutoObservable, observableRef, runInAction } from 'mobx';

import { SPEECH_CANCELLED, SPEECH_MAX_SECONDS, SPEECH_SAMPLE_RATE } from '../../../../shared/speech';
import { microphoneChoice } from './microphoneChoice';
import { browserRecorder } from './recorder';

import type { SpeechBridge, SpeechState } from '../../../../shared/speech';
import type { Recorder, Recording } from './recorder';

/** What a finished recording does with its text: adds it to the draft (Stop), or adds it and sends the message at once (Send). */
export type DictationDelivery = 'draft' | 'send';

/**
 * What became of the text: added to the draft a box shows, added and sent, kept in the stored draft of a chat no box shows now, or dropped because
 * the box that shows the draft cannot take it.
 */
export type DictationResult = 'inserted' | 'sent' | 'kept' | 'discarded';

/**
 * The draft a dictation started in, and the box that started it. The text goes back through `append`, which decides at that moment where it lands:
 * the box that shows the draft then, if it can be edited, or the stored draft of a chat nobody has open. It reads the latest words then, never the
 * ones the draft had when recording began, and it never writes to another draft.
 */
export interface DictationOwner {
    /** The box that started it, the same object for as long as it is on the page. */
    instance: object;
    /** The draft the box showed when the dictation started. */
    key: string;
    /**
     * Whether the dictation outlives its box: a chat's own draft, which goes on recording when the person opens another chat and comes back to
     * any box that shows the chat again. Unset for a draft that lives only in its box (a new chat's page, an edit of a message): leaving it ends the
     * dictation, as showing another draft in it does.
     */
    survives?: boolean;
    /** Whether the draft still has somewhere to go (its chat was not deleted). Read while recording and when the text comes. */
    alive?: () => boolean;
    /** Adds the text to the draft, and sends the message for `send`. */
    append: (text: string, delivery: DictationDelivery) => DictationResult;
    /** The dictation is over, however it ended: the box may take the focus back. */
    finished?: () => void;
}

export type DictationPhase =
    | { kind: 'idle' }
    /** Asking the system for the microphone, then opening it. */
    | { kind: 'permission' }
    | { kind: 'recording'; startedAt: number }
    | { kind: 'transcribing'; delivery: DictationDelivery }
    | { kind: 'error'; message: string };

export type DictationNote = { tone: 'info' | 'error'; message: string };

export interface DictationEnvironment {
    recorder: Recorder;
    /** The input device chosen in Settings > Dictation; unset for the system's default. */
    microphone: () => string | undefined;
    /** A short note for the person (a toast in the window). */
    notify: (note: DictationNote) => void;
    now: () => number;
    setInterval: (callback: () => void, ms: number) => unknown;
    clearInterval: (handle: unknown) => void;
    newId: () => string;
}

/** How often the elapsed time is read while recording, in ms. */
const TICK = 250;

export const MICROPHONE_DENIED = 'Allow Clowdy to use the microphone in your system settings';
export const NO_MICROPHONE = 'No microphone was found';
export const MICROPHONE_FAILED = "Couldn't start the microphone";
export const READ_FAILED = "Couldn't read the recording";
export const NOTHING_HEARD = 'No speech was recognized';
export const HIDDEN = 'Dictation stopped because the window was hidden';
export const FELL_BACK = "The chosen microphone isn't connected, so the system default is recording";
export const DISCARDED = 'The dictated text was discarded because the message box changed';
export const KEPT_UNSENT = "The dictated message is in its chat's draft and was not sent";
export const CHAT_GONE = 'Dictation stopped because its chat was deleted';

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function microphoneError(error: unknown): string {
    const name = error instanceof Error || (typeof error === 'object' && error !== null) ? (error as Error).name : '';

    if (name === 'NotAllowedError' || name === 'SecurityError') return MICROPHONE_DENIED;
    if (name === 'NotFoundError' || name === 'OverconstrainedError') return NO_MICROPHONE;

    return MICROPHONE_FAILED;
}

const defaultEnvironment = (): DictationEnvironment => ({
    recorder: browserRecorder,
    microphone: () => microphoneChoice.chosen?.id,
    notify: () => undefined,
    now: () => performance.now(),
    setInterval: (callback, ms) => window.setInterval(callback, ms),
    clearInterval: handle => window.clearInterval(handle as number),
    newId: () => crypto.randomUUID(),
});

/**
 * Dictation in one window: the speech model's state from main (`window.desktop.speech`), and the one dictation the window runs at a time, from the
 * microphone to the text in the message box that asked for it. A value of its own, as the remote environments are, so any message box can read it.
 */
export class Dictation {
    /** The bridge the window was started with: unset in a shell that predates dictation, where no microphone shows. */
    bridge: SpeechBridge | undefined = undefined;
    /** What main last said of the model; unset until the first answer. */
    state: SpeechState | undefined = undefined;
    phase: DictationPhase = { kind: 'idle' };
    /** The box the current dictation belongs to. */
    owner: DictationOwner | undefined = undefined;
    /** Whole seconds recorded so far. */
    elapsed = 0;
    /** The last change worth saying out loud, and the dictation it belongs to: the box that shows its draft says it (`announcementFor`). */
    announcement: { owner: DictationOwner; text: string } | undefined = undefined;

    private environment: DictationEnvironment;
    /** Bumped by every start and cancel: an answer that comes back for an older session is ignored. */
    private session = 0;
    private recording: Recording | undefined;
    private transcriptionId: string | undefined;
    private ticker: unknown;
    private stopListening: (() => void) | undefined;

    constructor(environment: Partial<DictationEnvironment> = {}) {
        this.environment = { ...defaultEnvironment(), ...environment };
        makeAutoObservable<
            Dictation,
            'environment' | 'session' | 'recording' | 'transcriptionId' | 'ticker' | 'stopListening'
        >(this, {
            bridge: false,
            state: observableRef,
            phase: observableRef,
            owner: observableRef,
            announcement: observableRef,
            environment: false,
            session: false,
            recording: false,
            transcriptionId: false,
            ticker: false,
            stopListening: false,
        });
    }

    /** Takes the bridge and follows the model's state. Without a bridge, dictation is not offered. */
    start(bridge: SpeechBridge | undefined, environment: Partial<DictationEnvironment> = {}): () => void {
        this.stopListening?.();
        this.environment = { ...this.environment, ...environment };
        this.bridge = bridge;
        this.state = undefined;

        if (!bridge) return () => undefined;

        let changed = false;
        const stop = bridge.onChange(state =>
            runInAction(() => {
                changed = true;
                this.state = state;
            })
        );

        // A window that goes out of sight (minimized, closed to the tray) must not keep the microphone: a recording or a wait for it ends there.
        const onVisibility = () => {
            if (document.visibilityState !== 'hidden') return;

            const { kind } = this.phase;

            if (kind !== 'recording' && kind !== 'permission') return;

            this.cancel();
            this.environment.notify({ tone: 'info', message: HIDDEN });
        };

        const page = typeof document === 'undefined' ? undefined : document;

        page?.addEventListener('visibilitychange', onVisibility);
        this.stopListening = () => {
            stop();
            page?.removeEventListener('visibilitychange', onVisibility);
        };
        void bridge
            .state()
            .then(state =>
                runInAction(() => {
                    if (!changed) this.state = state;
                })
            )
            .catch(() => undefined);

        return () => {
            this.stopListening?.();
            this.stopListening = undefined;
            this.cancel();
        };
    }

    /** Whether a microphone shows at all: a bridge, a first answer, and a computer that can run the model. */
    get offered(): boolean {
        return this.bridge !== undefined && this.state !== undefined && this.state.install.status !== 'unsupported';
    }

    get ready(): boolean {
        return this.state?.install.status === 'ready';
    }

    /** A dictation is under way (asking, recording or transcribing): no other one starts. */
    get busy(): boolean {
        const { kind } = this.phase;

        return kind === 'permission' || kind === 'recording' || kind === 'transcribing';
    }

    /**
     * The phase as the box `instance` showing the draft `key` sees it: the dictation's own phase in a box that shows its draft (any box for a chat's
     * draft, only the one that started it otherwise), idle for every other box and draft.
     */
    phaseFor(instance: object, key: string): DictationPhase {
        return this.owner && shows(this.owner, instance, key) ? this.phase : { kind: 'idle' };
    }

    /** What the live region of the box `instance` showing `key` says: the last announcement of a dictation of that draft. */
    announcementFor(instance: object, key: string): string {
        const { announcement } = this;

        return announcement && shows(announcement.owner, instance, key) ? announcement.text : '';
    }

    /** The chat draft that is being dictated into (asking, recording or transcribing), for the mark on its chat's row; unset otherwise. */
    get dictatingDraft(): string | undefined {
        return this.busy && this.owner?.survives ? this.owner.key : undefined;
    }

    /** The microphone's level now (0 to 1), for the meter, which reads it as often as it draws. */
    level(): number {
        return this.recording?.level() ?? 0;
    }

    /** Asks for the microphone and records for `owner`. False when the model is not installed or another dictation runs. */
    async begin(owner: DictationOwner): Promise<boolean> {
        const { bridge } = this;

        if (!bridge || !this.ready || this.busy) return false;

        const session = ++this.session;

        this.owner = owner;
        this.phase = { kind: 'permission' };
        this.announce('Waiting for the microphone');

        try {
            const access = await bridge.requestMicrophone();

            if (session !== this.session) return false;
            if (access === 'denied' || access === 'restricted') {
                this.fail(MICROPHONE_DENIED);

                return false;
            }

            const recording = await this.environment.recorder.open(this.environment.microphone());

            if (session !== this.session) {
                recording.cancel();

                return false;
            }

            runInAction(() => {
                this.recording = recording;
                this.elapsed = 0;
                this.phase = { kind: 'recording', startedAt: this.environment.now() };
                this.announce('Recording');
            });
            if (recording.fellBack) this.environment.notify({ tone: 'info', message: FELL_BACK });
            this.ticker = this.environment.setInterval(() => this.tick(), TICK);

            return true;
        } catch (error) {
            if (session === this.session) this.fail(microphoneError(error));

            return false;
        }
    }

    /** Ends the recording and turns the clip into text for the draft that owns it: added to the draft, or added and sent for `send`. */
    async finish(delivery: DictationDelivery = 'draft'): Promise<void> {
        const { bridge, recording } = this;

        if (!bridge || this.phase.kind !== 'recording' || !recording) return;

        const session = this.session;
        const id = this.environment.newId();

        this.stopTicker();
        this.recording = undefined;
        this.transcriptionId = id;
        this.phase = { kind: 'transcribing', delivery };
        this.announce(delivery === 'send' ? 'Transcribing and sending' : 'Transcribing');

        let samples: Float32Array;

        try {
            const clip = await recording.stop();

            samples = clip.size > 0 ? await this.environment.recorder.decode(clip) : new Float32Array();
            // A stop that came late (a busy or hidden window) still sends no more than the limit main takes.
            if (samples.length > SPEECH_MAX_SECONDS * SPEECH_SAMPLE_RATE)
                samples = samples.slice(0, SPEECH_MAX_SECONDS * SPEECH_SAMPLE_RATE);
        } catch {
            if (session === this.session) this.fail(READ_FAILED);

            return;
        }

        if (session !== this.session) return;

        if (samples.length === 0) {
            this.complete('', delivery);

            return;
        }

        try {
            const text = await bridge.transcribe(id, samples);

            if (session === this.session) this.complete(text.trim(), delivery);
        } catch (error) {
            if (session !== this.session || message(error) === SPEECH_CANCELLED) return;

            this.fail(message(error) || "Couldn't transcribe the recording");
        }
    }

    /** Drops what is under way: the audio of a recording, the clip being transcribed (a late answer is ignored), an error on show. */
    cancel(): void {
        const { phase, owner } = this;

        if (phase.kind === 'idle') return;

        this.session++;
        this.stopTicker();
        this.recording?.cancel();
        this.recording = undefined;

        if (phase.kind === 'transcribing' && this.transcriptionId)
            void this.bridge?.cancelTranscription(this.transcriptionId).catch(() => undefined);

        if (phase.kind !== 'error') this.announce('Dictation cancelled');

        this.transcriptionId = undefined;
        this.phase = { kind: 'idle' };
        this.owner = undefined;

        if (phase.kind !== 'error') owner?.finished?.();
    }

    /**
     * The box `instance` is leaving the page: whatever it started for a draft that lives only in it ends with it, so no microphone stays on for a
     * box that is gone. A chat's draft goes on: its chat's row shows it, and the chat's box takes it back when the chat is opened again.
     */
    release(instance: object): void {
        const { owner, phase } = this;

        if (owner?.instance !== instance) return;
        // An error of a chat's dictation closes with the box that shows it: nobody would see it.
        if (owner.survives && phase.kind !== 'error') return;

        this.cancel();
    }

    /**
     * The box `instance` now shows the draft `key`. For a draft that lives only in the box, another draft stops a recording or a wait for the
     * microphone, and closes an error; a clip being transcribed goes on, and its text lands only if the box shows that draft again when it arrives.
     * A chat's dictation goes on in the background.
     */
    keyChanged(instance: object, key: string): void {
        const { owner, phase } = this;

        if (owner?.instance !== instance || owner.key === key || phase.kind === 'transcribing') return;
        if (owner.survives && phase.kind !== 'error') return;

        this.cancel();
    }

    /** Downloads the model. Its progress and its end come through the state. */
    install(): void {
        void this.bridge?.install().catch(() => undefined);
    }

    cancelInstall(): void {
        void this.bridge?.cancelInstall().catch(() => undefined);
    }

    remove(): void {
        if (this.busy) this.cancel();

        void this.bridge
            ?.remove()
            .catch(error =>
                this.environment.notify({ tone: 'error', message: message(error) || "Couldn't remove the model" })
            );
    }

    private tick(): void {
        const { phase } = this;

        if (phase.kind !== 'recording') return;

        // The chat went away while it was being dictated into: nobody can see the recording or take its text.
        if (this.owner?.alive && !this.owner.alive()) {
            this.cancel();
            this.environment.notify({ tone: 'info', message: CHAT_GONE });

            return;
        }

        const seconds = (this.environment.now() - phase.startedAt) / 1000;
        const whole = Math.floor(seconds);

        if (whole !== this.elapsed) this.elapsed = whole;
        if (seconds >= SPEECH_MAX_SECONDS) void this.finish();
    }

    private stopTicker(): void {
        if (this.ticker === undefined) return;

        this.environment.clearInterval(this.ticker);
        this.ticker = undefined;
    }

    private complete(text: string, delivery: DictationDelivery): void {
        const { owner } = this;

        if (!text) {
            this.announce(NOTHING_HEARD);
            this.environment.notify({ tone: 'info', message: NOTHING_HEARD });
        } else {
            const result: DictationResult =
                owner && owner.alive?.() !== false ? owner.append(text, delivery) : 'discarded';

            if (result === 'inserted') this.announce('Dictated text added');
            else if (result === 'sent') this.announce('Dictated text added for sending');
            else if (result === 'kept') {
                this.announce('Dictated text added');
                if (delivery === 'send') this.environment.notify({ tone: 'info', message: KEPT_UNSENT });
            } else {
                this.announce(DISCARDED);
                this.environment.notify({ tone: 'info', message: DISCARDED });
            }
        }

        this.transcriptionId = undefined;
        this.phase = { kind: 'idle' };
        this.owner = undefined;

        owner?.finished?.();
    }

    private fail(reason: string): void {
        this.stopTicker();
        this.recording?.cancel();
        this.recording = undefined;
        this.transcriptionId = undefined;
        this.phase = { kind: 'error', message: reason };
        this.announce(reason);
    }

    private announce(text: string): void {
        if (this.owner) this.announcement = { owner: this.owner, text };
    }
}

/** Whether the box `instance` showing `key` shows the dictation of `owner`. */
function shows(owner: DictationOwner, instance: object, key: string): boolean {
    return owner.key === key && (owner.survives === true || owner.instance === instance);
}

/** The window's one dictation. */
export const dictation = new Dictation();
