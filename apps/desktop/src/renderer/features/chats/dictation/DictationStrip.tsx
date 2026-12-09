import { Button } from '@clowdy/components/Button';
import { Meter, ProgressBar } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';
import { Close } from '@clowdy/icons/14';
import { StopBold } from '@clowdy/icons/16';
import { useEffect, useRef, useState } from 'react';

import { formatElapsed } from './audio';
import styles from './Dictation.module.css';
import { dictation } from './dictationStore';

import type { DictationTarget } from './useDictationTarget';

/** How often the level meter reads the microphone, in ms: smooth enough to look alive, rare enough to cost nothing. */
const METER_INTERVAL = 66;

/** The microphone's level, read on its own clock so the rest of the box does not draw again for it. */
function LevelMeter() {
    const [level, setLevel] = useState(0);

    useEffect(() => {
        const timer = window.setInterval(() => setLevel(Math.round(dictation.level() * 50) / 50), METER_INTERVAL);

        return () => window.clearInterval(timer);
    }, []);

    return <Meter aria-label="Microphone level" value={level} maxValue={1} className={styles.meter} />;
}

/**
 * The line of the message box while it dictates: the level and the time while recording, with Stop and Cancel; a bar and Cancel while the clip is
 * transcribed; the reason when it failed. Escape anywhere in the box cancels. Its live region tells a screen reader what changed, and stays after
 * the line goes, so the end of a dictation is told too.
 */
export function DictationStrip({ target }: { target: DictationTarget }) {
    const strip = useRef<HTMLDivElement>(null);
    const primary = useRef<HTMLButtonElement>(null);
    const phase = dictation.phaseFor(target.instance, target.key);
    const active = phase.kind === 'permission' || phase.kind === 'recording' || phase.kind === 'transcribing';
    // An error stays until it is dismissed: Escape and the focus treat it like the other phases.
    const shown = active || phase.kind === 'error';
    // The live region outlives the strip, so the box also says how the dictation ended.
    const { announcement } = dictation;
    const spoken = announcement?.instance === target.instance ? announcement.text : '';

    // Escape in the box cancels, or dismisses an error, before the field or a menu of the box take it.
    useEffect(() => {
        const box = strip.current?.closest('[data-chat-composer]');

        if (!shown || !box) return;

        const onKeyDown = (event: Event) => {
            if ((event as KeyboardEvent).key !== 'Escape') return;

            event.preventDefault();
            event.stopPropagation();
            dictation.cancel();
        };

        box.addEventListener('keydown', onKeyDown, true);

        return () => box.removeEventListener('keydown', onKeyDown, true);
    }, [shown]);

    // The microphone button goes while the box dictates: the focus moves to the strip's main control (Dismiss after a failure), unless it was
    // elsewhere on the page.
    useEffect(() => {
        if (!shown) return;

        const focused = document.activeElement;
        const box = strip.current?.closest('[data-chat-composer]');

        if (!focused || focused === document.body || box?.contains(focused)) primary.current?.focus();
    }, [phase.kind]);

    return (
        <>
            <span aria-live="polite" className={styles.live}>
                {spoken}
            </span>
            {phase.kind !== 'idle' && (
                <div ref={strip} className={styles.strip} data-phase={phase.kind}>
                    {phase.kind === 'permission' && (
                        <Text variant="sm" color="secondary" className={styles.status}>
                            Waiting for the microphone
                        </Text>
                    )}
                    {phase.kind === 'recording' && (
                        <div className={styles.status}>
                            <span className={styles.dot} aria-hidden />
                            <LevelMeter />
                            <Text
                                variant="sm"
                                className={styles.time}
                                aria-label={`Recorded ${dictation.elapsed} seconds`}
                            >
                                {formatElapsed(dictation.elapsed)}
                            </Text>
                        </div>
                    )}
                    {phase.kind === 'transcribing' && (
                        <div className={styles.status}>
                            <Text variant="sm" color="secondary">
                                Transcribing
                            </Text>
                            <ProgressBar aria-label="Transcribing" isIndeterminate className={styles.meter} />
                        </div>
                    )}
                    {phase.kind === 'error' && (
                        <Text variant="sm" color="danger" className={styles.status} role="alert">
                            {phase.message}
                        </Text>
                    )}
                    <div className={styles.stripActions}>
                        {phase.kind === 'error' ? (
                            <Button
                                ref={primary}
                                variant="transparent"
                                color="secondary"
                                size="xs"
                                iconOnly
                                aria-label="Dismiss"
                                tooltip="Dismiss"
                                onPress={() => dictation.cancel()}
                            >
                                <Close />
                            </Button>
                        ) : (
                            <Button
                                ref={phase.kind === 'recording' ? undefined : primary}
                                variant="filling"
                                color="secondary"
                                size="sm"
                                aria-label="Cancel dictation"
                                onPress={() => dictation.cancel()}
                            >
                                Cancel
                            </Button>
                        )}
                        {phase.kind === 'recording' && (
                            <Button
                                ref={primary}
                                color="primary"
                                size="sm"
                                aria-label="Stop dictation"
                                onPress={() => void dictation.finish()}
                            >
                                <StopBold aria-hidden />
                                Stop
                            </Button>
                        )}
                    </div>
                </div>
            )}
        </>
    );
}
