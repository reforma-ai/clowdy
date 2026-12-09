import { Tooltip } from '@clowdy/components/Tooltip';

import { dictation } from './dictationStore';
import { VoiceWaveform } from './VoiceWaveform';

const readLevel = () => dictation.level();

/** Whether the chat `chatId` is being dictated into: its row shows `DictationRowStatus` in place of its status. */
export function isDictatingChat(chatId: string): boolean {
    return dictation.dictatingDraft === chatId;
}

/**
 * The mark at the end of a chat's row while its draft is dictated into from anywhere in the window: the voice in a few bars while recording, still
 * bars while the clip is transcribed. It says so in words to a screen reader and in its tooltip; opening the chat brings the dictation's controls back.
 */
export function DictationRowStatus({ className }: { className?: string }) {
    const { kind } = dictation.phase;
    const label =
        kind === 'recording'
            ? 'Dictation is recording'
            : kind === 'transcribing'
              ? 'Dictation is being transcribed'
              : 'Dictation is waiting for the microphone';

    return (
        <Tooltip content={label}>
            <span className={className} role="img" aria-label={label} tabIndex={-1} data-dictation={kind}>
                <VoiceWaveform level={readLevel} active={kind === 'recording'} compact />
            </span>
        </Tooltip>
    );
}
