import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Chip, type ChipTone } from '@clowdy/components/Chip';
import { RowActionButton } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { ProgressBar } from '@clowdy/components/ProgressBar';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Trash } from '@clowdy/icons/14';

import { Credit, downloadLegend, megabytes } from '../chats/dictation/DictationSetup';
import { dictation } from '../chats/dictation/dictationStore';
import { MicrophoneSettings } from '../chats/dictation/MicrophoneChooser';
import { SystemAccessLink } from './SystemAccessLink';

import type { SpeechModelStatus, SpeechState } from '../../../shared/speech';
import type { MicrophoneSource } from '../chats/dictation/microphones';

const STATUS: Record<SpeechModelStatus['status'], { label: () => string; tone: ChipTone }> = {
    missing: { label: m.desktop_settings_dictation_missing, tone: 'neutral' },
    downloading: { label: m.desktop_settings_dictation_downloading, tone: 'primary' },
    failed: { label: m.desktop_settings_dictation_failed, tone: 'danger' },
    ready: { label: m.desktop_settings_dictation_installed, tone: 'success' },
    unsupported: { label: m.desktop_settings_dictation_unavailable, tone: 'neutral' },
};

function confirmRemove({ name, size }: SpeechState['model']): void {
    openConfirmModal({
        title: m.desktop_settings_dictation_remove(),
        message: m.desktop_settings_dictation_remove_desc({ name, size: megabytes(size) }),
        confirmLabel: m.desktop_settings_extra_remove_model(),
        destructive: true,
        initialFocus: 'cancel',
        onConfirm: () => dictation.remove(),
    });
}

/** The control at the end of the model's row: what can be done with it now. */
function ModelAction({ state }: { state: SpeechState }) {
    const { install, model } = state;

    switch (install.status) {
        case 'missing':
            return (
                <Button color="contrast" size="sm" onPress={() => dictation.install()}>
                    {m.desktop_settings_copy_download()}
                </Button>
            );
        case 'failed':
            return (
                <Button color="contrast" size="sm" onPress={() => dictation.install()}>
                    {m.common_retry()}
                </Button>
            );
        case 'downloading':
            return (
                <Button variant="filling" color="secondary" size="sm" onPress={() => dictation.cancelInstall()}>
                    {m.desktop_settings_dictation_cancel()}
                </Button>
            );
        case 'ready':
            return (
                <SettingsLayout.RowActions>
                    <RowActionButton
                        icon={<Trash aria-hidden="true" />}
                        label={m.desktop_settings_extra_remove_model()}
                        color="danger"
                        size="sm"
                        isDisabled={dictation.busy}
                        disabledReason={dictation.busy ? m.desktop_settings_dictation_finish_first() : undefined}
                        onPress={() => confirmRemove(model)}
                    />
                </SettingsLayout.RowActions>
            );
        default:
            return null;
    }
}

/** Under the model's row: the progress of a download, or why the last one failed. */
function ModelFooter({ state }: { state: SpeechState }) {
    const { install, model } = state;

    if (install.status === 'failed')
        return (
            <Text variant="sm" color="danger" role="alert">
                {install.detail}
            </Text>
        );

    if (install.status !== 'downloading') return null;

    const total = install.total || model.size;

    return (
        <Box direction="column" gap="xs">
            <ProgressBar
                aria-label={m.desktop_settings_dictation_download_progress({ name: model.name })}
                value={install.received}
                maxValue={Math.max(total, 1)}
            />
            <Text variant="sm" color="secondary">
                {downloadLegend(install.received, total)}
            </Text>
        </Box>
    );
}

function ModelDescription({ state }: { state: SpeechState }) {
    const { install, model } = state;

    if (install.status === 'unsupported') return install.detail;

    return (
        <>
            {install.status === 'ready'
                ? m.desktop_settings_dictation_local_size({ size: megabytes(model.size) })
                : m.desktop_settings_dictation_download_size({ size: megabytes(model.size) })}{' '}
            <Credit model={model} inline />
        </>
    );
}

/**
 * Settings > Dictation: the speech model on this computer (download with its progress, cancel, retry, and removal after a confirmation) and the
 * microphone dictation records from. Opening the page asks for nothing and records nothing; opening its chooser starts a live preview. `microphones` replaces the page's device list in tests.
 */
export function DictationPage({
    microphones,
    openSystemAccess,
}: {
    microphones?: MicrophoneSource;
    openSystemAccess?: () => void;
} = {}) {
    const { state, bridge } = dictation;

    if (!bridge)
        return <SettingsLayout.Page description={m.desktop_settings_extra_update_the_app_to_use_dictation()} />;

    const status = state && STATUS[state.install.status];

    return (
        <SettingsLayout.Page
            description={m.desktop_settings_extra_turn_speech_into_text_in_the_message_box_recognition_runs_on_this_computer_and_audio_is_never_sent_anywhere()}
        >
            <SettingsLayout.Section title={m.desktop_settings_extra_speech_model()}>
                <SettingsLayout.Card>
                    {state && status ? (
                        <SettingsLayout.Row
                            title={
                                <Box as="span" direction="row" align="center" gap="sm" wrap>
                                    <span>{state.model.name}</span>
                                    <Chip tone={status.tone} shape="pill">
                                        {status.label()}
                                    </Chip>
                                </Box>
                            }
                            description={<ModelDescription state={state} />}
                            footer={
                                state.install.status === 'downloading' || state.install.status === 'failed' ? (
                                    <ModelFooter state={state} />
                                ) : undefined
                            }
                        >
                            <ModelAction state={state} />
                        </SettingsLayout.Row>
                    ) : (
                        <SettingsLayout.Row
                            title={m.desktop_settings_extra_speech_model()}
                            description={m.desktop_settings_extra_reading_the_model_s_state()}
                        />
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {state?.install.status !== 'unsupported' && (
                <SettingsLayout.Section title={m.desktop_settings_copy_microphone()}>
                    <SettingsLayout.Card>
                        <SettingsLayout.Row
                            title={m.desktop_settings_extra_input_device()}
                            description={m.desktop_settings_extra_choose_the_microphone_used_for_dictation()}
                            controlWidth
                        >
                            <MicrophoneSettings microphones={microphones} />
                        </SettingsLayout.Row>
                        {openSystemAccess && window.desktop?.platform === 'darwin' && (
                            <SystemAccessLink
                                description={m.desktop_dictation_system_access()}
                                onOpen={openSystemAccess}
                            />
                        )}
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
}
