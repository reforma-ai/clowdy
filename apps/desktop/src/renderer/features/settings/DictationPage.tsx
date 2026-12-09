import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Chip, type ChipTone } from '@clowdy/components/Chip';
import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { ProgressBar } from '@clowdy/components/ProgressBar';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';

import { Credit, downloadLegend, megabytes } from '../chats/dictation/DictationSetup';
import { dictation } from '../chats/dictation/dictationStore';
import { type MicrophoneOption, microphoneChoice } from '../chats/dictation/microphoneChoice';
import { type MicrophoneList, type MicrophoneSource, useMicrophones } from '../chats/dictation/microphones';

import type { SpeechModelStatus, SpeechState } from '../../../shared/speech';

const STATUS: Record<SpeechModelStatus['status'], { label: string; tone: ChipTone }> = {
    missing: { label: 'Not downloaded', tone: 'neutral' },
    downloading: { label: 'Downloading', tone: 'primary' },
    failed: { label: 'Download failed', tone: 'danger' },
    ready: { label: 'Installed', tone: 'success' },
    unsupported: { label: 'Unavailable', tone: 'neutral' },
};

/** The id of the System default entry; never a device's, since the page leaves Chromium's default aliases out. */
const SYSTEM_DEFAULT = 'default';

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
                <Button
                    variant="filling"
                    color="danger"
                    size="sm"
                    isDisabled={dictation.busy}
                    disabledReason={dictation.busy ? 'Finish the dictation in progress first' : undefined}
                    onPress={() => confirmRemove(model)}
                >
                    Remove model
                </Button>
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

/** The entries of the microphone list: System default, the devices by name, and a chosen device that is not plugged in now. */
function microphoneItems(list: MicrophoneList, chosen: MicrophoneOption | null): MicrophoneOption[] {
    const devices = list.kind === 'listed' ? list.devices : [];
    const items = [{ id: SYSTEM_DEFAULT, label: 'System default' }, ...devices];

    if (chosen && !devices.some(device => device.id === chosen.id))
        items.push({
            id: chosen.id,
            label: list.kind === 'listed' ? `${chosen.label} (not connected)` : chosen.label,
        });

    return items;
}

function microphoneDescription(list: MicrophoneList, chosen: MicrophoneOption | null): string {
    if (list.kind === 'locked') return 'Your microphones are listed here once Clowdy is allowed to use the microphone';

    if (list.kind === 'listed' && chosen && !list.devices.some(device => device.id === chosen.id))
        return "This microphone isn't connected, so dictation records from the system default";

    return 'The input dictation records from. A change applies to the next dictation.';
}

/**
 * Settings > Dictation: the speech model on this computer (download with its progress, cancel, retry, and removal after a confirmation) and the
 * microphone dictation records from. Opening the page asks for nothing and records nothing: the microphones are listed only when the system already
 * lets Clowdy use them. `microphones` replaces the page's device list in tests.
 */
export function DictationPage({ microphones }: { microphones?: MicrophoneSource } = {}) {
    const list = useMicrophones(microphones);
    const { state, bridge } = dictation;

    if (!bridge) return <SettingsLayout.Page description="Update the app to use dictation" />;

    const chosen = microphoneChoice.chosen;
    const items = microphoneItems(list, chosen);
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
                            description={microphoneDescription(list, chosen)}
                            controlWidth="14rem"
                        >
                            <Select
                                size="sm"
                                items={items}
                                selectedKey={chosen?.id ?? SYSTEM_DEFAULT}
                                onSelectionChange={(key: unknown) => {
                                    if (typeof key !== 'string') return;

                                    const option = items.find(item => item.id === key);

                                    microphoneChoice.choose(
                                        key === SYSTEM_DEFAULT || !option
                                            ? null
                                            : { id: option.id, label: chosen?.id === key ? chosen.label : option.label }
                                    );
                                }}
                            >
                                {item => <ListBoxItem id={item.id} text={item.label} />}
                            </Select>
                        </SettingsLayout.Row>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
}
