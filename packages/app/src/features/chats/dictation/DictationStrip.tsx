import { Button } from '@clowdy/components/Button';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';
import { SendBold, StopBold } from '@clowdy/icons/16';
import { type RefObject, useEffect, useRef } from 'react';

import { formatElapsed } from './audio';
import styles from './Dictation.module.css';
import { type DictationPhase, dictation } from './dictationStore';
import { VoiceWaveform } from './VoiceWaveform';

import type { DictationTarget } from './useDictationTarget';

/** Whether the phase takes the place of the box's controls: from the wait for the microphone to the end of the transcription. */
export function isDictating(phase: DictationPhase): boolean {
    return phase.kind === 'permission' || phase.kind === 'recording' || phase.kind === 'transcribing';
}

const readLevel = () => dictation.level();

/**
 * Escape anywhere in the box cancels, or dismisses an error, before the field or a menu of the box take it; and when the bar or the error comes, the
 * focus moves to its main control unless it was elsewhere on the page (the microphone button it was on is gone).
 */
function useDictationKeys(
    element: RefObject<HTMLElement | null>,
    primary: RefObject<HTMLButtonElement | null>,
    kind: string
) {
    const shown = kind !== 'idle';

    useEffect(() => {
        const box = element.current?.closest('[data-chat-composer]');

        if (!shown || !box) return;

        // On the window, in the capture phase: a tooltip that a focused button shows closes on Escape from a capture listener on the document,
        // which would take the first Escape before one on the box.
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || !(event.target instanceof Node) || !box.contains(event.target)) return;

            event.preventDefault();
            event.stopPropagation();
            dictation.cancel();
        };

        window.addEventListener('keydown', onKeyDown, true);

        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [shown]);

    useEffect(() => {
        if (!shown) return;

        const focused = document.activeElement;
        const box = element.current?.closest('[data-chat-composer]');

        if (!focused || focused === document.body || box?.contains(focused)) primary.current?.focus();
    }, [kind]);
}

/**
 * The box's live region: what changed in a dictation of the draft it shows, said to a screen reader. It stays on the page when the bar goes, so the
 * end of a dictation is said too.
 */
export function DictationLive({ target }: { target: DictationTarget }) {
    return (
        <span aria-live="polite" className={styles.live}>
            {dictation.announcementFor(target.instance, target.key)}
        </span>
    );
}

/**
 * The line that takes the place of the box's controls while it dictates: Cancel at the start, the voice as it is heard, the time, then Stop, which
 * adds the text to the draft, and Send, which adds it and sends the message at once. While the clip is transcribed the voice stops and the button
 * that was pressed spins; Cancel drops the clip.
 */
export function DictationBar({ target, isEditing = false }: { target: DictationTarget; isEditing?: boolean }) {
    const sendLabel = isEditing ? m.desktop_dictation_stop_and_submit_edit() : m.desktop_dictation_stop_and_send();
    const bar = useRef<HTMLDivElement>(null);
    const primary = useRef<HTMLButtonElement>(null);
    const cancel = useRef<HTMLButtonElement>(null);
    const phase = dictation.phaseFor(target.instance, target.key);
    const recording = phase.kind === 'recording';
    const delivery = phase.kind === 'transcribing' ? phase.delivery : undefined;

    // Stop is where the focus goes while recording; Cancel is the one control left while waiting.
    useDictationKeys(bar, recording ? primary : cancel, isDictating(phase) ? phase.kind : 'idle');

    if (!isDictating(phase)) return null;

    return (
        <div
            ref={bar}
            className={styles.bar}
            data-phase={phase.kind}
            role="group"
            aria-label={m.desktop_conversation_dictation()}
        >
            <Button
                ref={cancel}
                variant="ghost"
                color="secondary"
                size="sm"
                iconOnly
                rounded
                aria-label={
                    delivery ? m.desktop_conversation_cancel_transcription() : m.desktop_conversation_cancel_dictation()
                }
                tooltip={m.desktop_conversation_cancel()}
                onPress={() => dictation.cancel()}
            >
                <Close />
            </Button>

            <div className={styles.voice}>
                {phase.kind === 'permission' ? (
                    <Text variant="sm" color="secondary" className={styles.status}>
                        {m.desktop_mic_waiting()}
                    </Text>
                ) : (
                    <VoiceWaveform level={readLevel} active={recording} />
                )}
            </div>

            {phase.kind === 'recording' && (
                <Text
                    variant="sm"
                    color="secondary"
                    className={styles.time}
                    role="timer"
                    aria-label={`Recording, ${dictation.elapsed} seconds`}
                >
                    {formatElapsed(dictation.elapsed)}
                </Text>
            )}
            {delivery && (
                <Text variant="sm" color="secondary" className={styles.time}>
                    {m.desktop_dictation_transcribing()}
                </Text>
            )}

            <Button
                ref={primary}
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                rounded
                aria-label={m.desktop_conversation_stop_and_add_to_draft()}
                tooltip={m.desktop_conversation_stop_and_add_to_draft()}
                isDisabled={!recording && delivery !== 'draft'}
                isPending={delivery === 'draft'}
                onPress={() => void dictation.finish('draft')}
            >
                <StopBold />
            </Button>
            <Button
                color="primary"
                size="sm"
                iconOnly
                rounded
                aria-label={sendLabel}
                tooltip={sendLabel}
                isDisabled={!recording && delivery !== 'send'}
                isPending={delivery === 'send'}
                onPress={() => void dictation.finish('send')}
            >
                <SendBold />
            </Button>
        </div>
    );
}

/**
 * The words heard so far while the box dictates (experimental live text): under the draft, muted and slanted, so they read as not yet written. They
 * are never part of the draft: Stop and Send add the text of the whole recording, Cancel drops them. At most three lines show: the box keeps to the
 * newest words as they come, and scrolls back to the older ones, with faded edges and no bar; scrolled back, it stays there until it is scrolled to the
 * end again. Hidden from screen readers, which would read every change; the live region says when the text is added.
 */
export function DictationProvisional({ target }: { target: DictationTarget }) {
    const text = dictation.provisionalFor(target.instance, target.key);

    if (!text) return null;

    return (
        <Scrollable
            className={styles.provisional}
            scrollbar={false}
            edgeFade
            stickToBottom
            data-dictation-provisional=""
            aria-hidden="true"
        >
            <span>{text}</span>
        </Scrollable>
    );
}

/** Why a dictation of the draft the box shows failed, above the box's controls, until it is dismissed (Escape or its cross). */
export function DictationError({ target }: { target: DictationTarget }) {
    const strip = useRef<HTMLDivElement>(null);
    const dismiss = useRef<HTMLButtonElement>(null);
    const phase = dictation.phaseFor(target.instance, target.key);

    useDictationKeys(strip, dismiss, phase.kind === 'error' ? 'error' : 'idle');

    if (phase.kind !== 'error') return null;

    return (
        <div ref={strip} className={styles.strip} data-phase="error">
            <Text variant="sm" color="danger" className={styles.status} role="alert">
                {phase.message}
            </Text>
            <Button
                ref={dismiss}
                variant="transparent"
                color="secondary"
                size="xs"
                iconOnly
                aria-label={m.desktop_conversation_dismiss()}
                tooltip={m.desktop_conversation_dismiss()}
                onPress={() => dictation.cancel()}
            >
                <Close />
            </Button>
        </div>
    );
}
