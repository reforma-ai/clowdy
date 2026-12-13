import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Chip, type ChipTone } from '@clowdy/components/Chip';
import { RowActionButton } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { ProgressBar } from '@clowdy/components/ProgressBar';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Trash } from '@clowdy/icons/14';

import { Credit, downloadLegend, megabytes } from '../chats/dictation/DictationSetup';
import { dictation } from '../chats/dictation/dictationStore';
import { MicrophoneSettings } from '../chats/dictation/MicrophoneChooser';

import type { SpeechModelStatus, SpeechState } from '../../../shared/speech';
import type { MicrophoneSource } from '../chats/dictation/microphones';

const STATUS: Record<SpeechModelStatus['status'], { label: string; tone: ChipTone }> = {
    missing: { label: 'Not downloaded', tone: 'neutral' },
    downloading: { label: 'Downloading', tone: 'primary' },
    failed: { label: 'Download failed', tone: 'danger' },
    ready: { label: 'Installed', tone: 'success' },
    unsupported: { label: 'Unavailable', tone: 'neutral' },
};

function confirmRemove({ name, size }: SpeechState['model']): void {
    openConfirmModal({
        title: 'Remove the speech model?',
        message: `${name} (${megabytes(size)}) will be deleted from this computer. Dictation can't be used until you download it again.`,
        confirmLabel: 'Remove model',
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
                    Download
                </Button>
            );
        case 'failed':
            return (
                <Button color="contrast" size="sm" onPress={() => dictation.install()}>
                    Retry
                </Button>
            );
        case 'downloading':
            return (
                <Button variant="filling" color="secondary" size="sm" onPress={() => dictation.cancelInstall()}>
                    Cancel download
                </Button>
            );
        case 'ready':
            return (
                <SettingsLayout.RowActions>
                    <RowActionButton
                        icon={<Trash aria-hidden="true" />}
                        label="Remove model"
                        color="danger"
                        size="sm"
                        isDisabled={dictation.busy}
                        disabledReason={dictation.busy ? 'Finish the dictation in progress first' : undefined}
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
                aria-label={`Downloading ${model.name}`}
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
                ? `${megabytes(model.size)} on this computer. `
                : `${megabytes(model.size)} download. `}
            <Credit model={model} inline />
        </>
    );
}

/**
 * Settings > Dictation: the speech model on this computer (download with its progress, cancel, retry, and removal after a confirmation) and the
 * microphone dictation records from. Opening the page asks for nothing and records nothing; opening its chooser starts a live preview. `microphones` replaces the page's device list in tests.
 */
export function DictationPage({ microphones }: { microphones?: MicrophoneSource } = {}) {
    const { state, bridge } = dictation;

    if (!bridge) return <SettingsLayout.Page description="Update the app to use dictation" />;

    const status = state && STATUS[state.install.status];

    return (
        <SettingsLayout.Page description="Turn speech into text in the message box. Recognition runs on this computer, and audio is never sent anywhere.">
            <SettingsLayout.Section title="Speech model">
                <SettingsLayout.Card>
                    {state && status ? (
                        <SettingsLayout.Row
                            title={
                                <Box as="span" direction="row" align="center" gap="sm" wrap>
                                    <span>{state.model.name}</span>
                                    <Chip tone={status.tone} shape="pill">
                                        {status.label}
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
                        <SettingsLayout.Row title="Speech model" description="Reading the model's state" />
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {state?.install.status !== 'unsupported' && (
                <SettingsLayout.Section title="Microphone">
                    <SettingsLayout.Card>
                        <SettingsLayout.Row
                            title="Input device"
                            description="Choose the microphone used for dictation"
                            controlWidth
                        >
                            <MicrophoneSettings microphones={microphones} />
                        </SettingsLayout.Row>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
}
