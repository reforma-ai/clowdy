import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, observableRef, runInAction } from 'mobx';

import {
    SPEECH_BRIDGE_MAX_SECONDS,
    SPEECH_CANCELLED,
    SPEECH_MAX_SECONDS,
    SPEECH_SAMPLE_RATE,
} from '../../../../shared/speech';
import { joinPieces, splitClip } from '../../../../shared/speechClip';
import { type LiveRequest, LiveTranscript } from './liveTranscript';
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
    /** Whether the words show while recording (experimental). The draft gets the text of the whole recording either way. */
    live: boolean;
}

/** How often the elapsed time is read while recording, in ms. */
const TICK = 250;

/** The least time between the end of one live decode and the start of the next, in ms; a slow decode waits as long as it took. */
const LIVE_GAP = 500;

/** Live text while recording: one decode at a time, a rest after each, and off for the rest of the recording after a failure. */
interface LiveSession {
    transcript: LiveTranscript;
    voiceId: string;
    scanned: number;
    busy: boolean;
    failed: boolean;
    /** When the next decode may start (`environment.now()`). */
    readyAt: number;
    /** The detector batch or decode under way, settled once its answer is taken: Stop waits for it instead of asking again. */
    pending: Promise<void> | undefined;
    /** Stop or Send came: no new live decode starts, the rest is the final text's. */
    finishing: boolean;
}

/** The most samples one detector call takes (`SpeechBridge.voiceActivity`), and its frame. */
const VOICE_BATCH = 16_384;
const VOICE_FRAME = 512;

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
    live: true,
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
    /**
     * The words heard so far, decoded while recording and kept on show while finalizing: provisional, never written to the
     * draft. Empty when there are none or live text is off.
     */
    provisional = '';

    private environment: DictationEnvironment;
    /** Bumped by every start and cancel: an answer that comes back for an older session is ignored. */
    private session = 0;
    private recording: Recording | undefined;
    private transcriptionId: string | undefined;
    private ticker: unknown;
    private stopListening: (() => void) | undefined;
    private live: LiveSession | undefined;

    constructor(environment: Partial<DictationEnvironment> = {}) {
        this.environment = { ...defaultEnvironment(), ...environment };
        makeAutoObservable<
            Dictation,
            'environment' | 'session' | 'recording' | 'transcriptionId' | 'ticker' | 'stopListening' | 'live'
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
            live: false,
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

    /** The provisional words of a dictation of the draft the box `instance` showing `key` shows; empty for every other box and draft. */
    provisionalFor(instance: object, key: string): string {
        return this.owner && shows(this.owner, instance, key) ? this.provisional : '';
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
                this.provisional = '';
                this.live =
                    this.environment.live && recording.heard
                        ? {
                              transcript: new LiveTranscript(Boolean(this.bridge?.voiceActivity)),
                              voiceId: this.environment.newId(),
                              scanned: 0,
                              busy: false,
                              failed: false,
                              readyAt: 0,
                              pending: undefined,
                              finishing: false,
                          }
                        : undefined;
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

    /**
     * Ends the recording and turns it into text for the draft that owns it: added to the draft, or added and sent for `send`. With live text, the text
     * is the live one, finished: the phrases it froze stay as they are, a decode under way is waited for, and only what no decode heard to its end is
     * decoded now, so a recording the live text kept up with is delivered at once. The whole clip is transcribed only when the live text cannot vouch
     * for every word: no tap or detector, a failed live decode, or a tap that lost audio.
     */
    async finish(delivery: DictationDelivery = 'draft'): Promise<void> {
        const { bridge, recording } = this;

        if (!bridge || this.phase.kind !== 'recording' || !recording) return;

        const session = this.session;
        const id = this.environment.newId();
        const live = this.live;

        this.stopTicker();
        this.phase = { kind: 'transcribing', delivery };
        this.announce(delivery === 'send' ? 'Transcribing and sending' : 'Transcribing');

        if (live) live.finishing = true;

        // The tap first, while the microphone is still on, so it holds the last words said before the press. Cancel meanwhile ends the recording.
        const heard =
            live && !live.failed && recording.drain ? await recording.drain().catch(() => undefined) : undefined;

        if (session !== this.session) return;

        this.recording = undefined;

        const stopped = recording.stop();
        // Observe capture failure immediately while live finalization is pending; the fallback still awaits the original promise.
        void stopped.catch(() => undefined);

        if (heard && live) {
            const text = await this.finishLive(
                live,
                heard.subarray(0, SPEECH_MAX_SECONDS * SPEECH_SAMPLE_RATE),
                session
            );

            if (session !== this.session) {
                void stopped.catch(() => undefined);

                return;
            }

            if (text !== undefined) {
                void stopped.catch(() => undefined);
                this.closeLive();
                this.complete(text, delivery);

                return;
            }
        }

        // The live text stays on show while the whole recording is transcribed; a live decode still running is ignored when it ends.
        this.closeLive();
        this.transcriptionId = id;

        let samples: Float32Array;

        try {
            const clip = await stopped;

            samples = clip.size > 0 ? await this.environment.recorder.decode(clip) : new Float32Array();
            // A stop that came late (a busy or hidden window) still transcribes no more than the limit.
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

        // A recording longer than one call takes goes as several clips cut at quiet places, one after another: every shell takes a clip of
        // `SPEECH_BRIDGE_MAX_SECONDS`, an older one no more. The draft gets their texts joined, once, after the last; a failure of any adds nothing.
        const clips = splitClip(samples, SPEECH_SAMPLE_RATE, SPEECH_BRIDGE_MAX_SECONDS);
        const texts: string[] = [];

        try {
            for (const [index, clip] of clips.entries()) {
                const clipId = index === 0 ? id : this.environment.newId();

                this.transcriptionId = clipId;
                // A view would carry the whole recording's buffer over IPC: a part goes as a copy of its own.
                texts.push(await bridge.transcribe(clipId, clips.length === 1 ? clip : clip.slice()));

                // Cancelled, or another dictation began, while this clip was transcribed: the rest is not sent.
                if (session !== this.session) return;
            }

            this.complete(joinPieces(texts), delivery);
        } catch (error) {
            if (session !== this.session || message(error) === SPEECH_CANCELLED) return;

            this.fail(message(error) || "Couldn't transcribe the recording");
        }
    }

    /**
     * The live text of `live` made final over all it `heard`: the detector catches up to the end, the phrase under way ends there, and what no decode
     * heard to its end is decoded, one part after another, each frozen as it comes. Nothing new to decode delivers at once. Unset when the live text
     * cannot finish (a detector or decode failed, or it was cancelled): the caller transcribes the whole clip instead, or stops.
     */
    private async finishLive(live: LiveSession, heard: Float32Array, session: number): Promise<string | undefined> {
        const { bridge } = this;

        // A detector batch or decode under way is taken as it comes, never asked again.
        while (live.pending) await live.pending;

        if (!bridge || live.failed || session !== this.session) return undefined;

        const { transcript } = live;

        if (transcript.gated) {
            if (!bridge.voiceActivity) return undefined;

            const end = Math.ceil(heard.length / VOICE_FRAME) * VOICE_FRAME;

            while (live.scanned < end) {
                const from = live.scanned;
                const to = Math.min(from + VOICE_BATCH, end);
                // The last frame is padded with silence: the detector takes whole frames.
                const batch = new Float32Array(to - from);

                batch.set(heard.subarray(from, Math.min(to, heard.length)));

                let decisions: unknown;

                try {
                    decisions = await bridge.voiceActivity(live.voiceId, batch);
                } catch {
                    return undefined;
                }

                if (session !== this.session || !validDecisions(decisions, (to - from) / VOICE_FRAME)) return undefined;

                transcript.observe(from, decisions);
                live.scanned = to;
            }
        }

        transcript.end(heard.length);

        for (let request = transcript.finalNext(heard); request; request = transcript.finalNext(heard)) {
            const clipId = this.environment.newId();
            let text: string;

            this.transcriptionId = clipId;

            try {
                text = await bridge.transcribe(clipId, heard.slice(request.from, request.to));
            } catch {
                return undefined;
            }

            if (session !== this.session) return undefined;

            transcript.accept(request, text.trim());
            this.provisional = transcript.text;
        }

        return transcript.text;
    }

    /** Drops what is under way: the audio of a recording, the clip being transcribed (a late answer is ignored), an error on show. */
    cancel(): void {
        const { phase, owner } = this;

        if (phase.kind === 'idle') return;

        this.session++;
        this.stopTicker();
        this.recording?.cancel();
        this.recording = undefined;
        this.closeLive();
        this.provisional = '';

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

        void this.bridge?.remove().catch(error =>
            this.environment.notify({
                tone: 'error',
                message: message(error) || m.desktop_couldn_t_remove_the_model(),
            })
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
        else this.pumpLive();
    }

    /**
     * Starts the next live decode when none runs, the rest after the last is over and enough new audio came. It goes through the same bridge as the
     * final clip, so the final one waits at most for the one decode under way; that one is never cancelled (cancelling ends the worker, and the
     * model would load again). Its answer counts only while the same recording goes on.
     */
    private pumpLive(): void {
        const { live, recording, bridge } = this;

        if (!live || live.busy || live.failed || live.finishing || !recording?.heard || !bridge) return;
        if (this.environment.now() < live.readyAt) return;

        const heard = recording.heard();
        if (bridge.voiceActivity && heard.length - live.scanned >= 512) {
            const from = live.scanned;
            const to = Math.min(from + 512 * 32, Math.floor(heard.length / 512) * 512);
            live.busy = true;
            this.track(
                live,
                bridge.voiceActivity(live.voiceId, heard.slice(from, to)).then(
                    decisions => {
                        live.busy = false;
                        if (live !== this.live) return;
                        if (!validDecisions(decisions, (to - from) / VOICE_FRAME)) {
                            this.failLive(live);
                            return;
                        }
                        live.transcript.observe(from, decisions);
                        live.scanned = to;
                        // Catch up detection before spending time decoding an older preview on a slow recognizer.
                        if (heard.length - to < 512) this.decodeLive(live, heard.subarray(0, to));
                    },
                    () => {
                        live.busy = false;
                        this.failLive(live);
                    }
                )
            );
            return;
        }
        this.decodeLive(live, heard);
    }

    private failLive(live: LiveSession): void {
        if (live !== this.live) return;
        live.failed = true;
        this.provisional = '';
        void this.bridge?.closeVoiceActivity?.(live.voiceId).catch(() => undefined);
    }

    private closeLive(): void {
        const live = this.live;
        this.live = undefined;
        if (live) void this.bridge?.closeVoiceActivity?.(live.voiceId).catch(() => undefined);
    }

    private decodeLive(live: LiveSession, heard: Float32Array): void {
        const bridge = this.bridge;
        if (!bridge || live !== this.live || live.finishing) return;
        const request = live.transcript.next(heard);

        if (!request) return;

        const samples = heard.slice(request.from, request.to);
        const started = this.environment.now();

        live.busy = true;
        this.track(
            live,
            bridge.transcribe(this.environment.newId(), samples).then(
                text => this.liveAnswered(live, request, text, started),
                () => this.liveAnswered(live, request, undefined, started)
            )
        );
    }

    /** Keeps `work` as the live text's call under way until it settles (`LiveSession.pending`). */
    private track(live: LiveSession, work: Promise<void>): void {
        const pending: Promise<void> = work
            .catch(() => this.failLive(live))
            .finally(() => {
                if (live.pending === pending) live.pending = undefined;
            });

        live.pending = pending;
    }

    private liveAnswered(live: LiveSession, request: LiveRequest, text: string | undefined, started: number): void {
        const now = this.environment.now();

        live.busy = false;
        live.readyAt = now + Math.max(LIVE_GAP, now - started);

        if (live !== this.live) return;

        if (text === undefined) {
            // Off for the rest of this recording: Stop still transcribes the whole of it.
            this.failLive(live);

            return;
        }

        live.transcript.accept(request, text.trim());
        this.provisional = live.transcript.text;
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
        this.provisional = '';
        this.phase = { kind: 'idle' };
        this.owner = undefined;

        owner?.finished?.();
    }

    private fail(reason: string): void {
        this.stopTicker();
        this.recording?.cancel();
        this.recording = undefined;
        this.closeLive();
        this.provisional = '';
        this.transcriptionId = undefined;
        this.phase = { kind: 'error', message: reason };
        this.announce(reason);
    }

    private announce(text: string): void {
        if (this.owner) this.announcement = { owner: this.owner, text };
    }
}

/** Whether the detector answered `count` decisions, one per frame. */
function validDecisions(decisions: unknown, count: number): decisions is boolean[] {
    return (
        Array.isArray(decisions) && decisions.length === count && decisions.every(value => typeof value === 'boolean')
    );
}

/** Whether the box `instance` showing `key` shows the dictation of `owner`. */
function shows(owner: DictationOwner, instance: object, key: string): boolean {
    return owner.key === key && (owner.survives === true || owner.instance === instance);
}

/** The window's one dictation. */
export const dictation = new Dictation();
