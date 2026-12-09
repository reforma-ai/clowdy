import { Button } from '@clowdy/components/Button';
import { ProgressBar } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';

import styles from './Dictation.module.css';
import { dictation } from './dictationStore';

import type { SpeechModelInfo } from '../../../../shared/speech';

/** Bytes as whole megabytes, as the model's size is told. */
export function megabytes(bytes: number): string {
    return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

function Credit({ model }: { model: SpeechModelInfo }) {
    return (
        <Text variant="xs" color="secondary">
            {'Model by '}
            <Button variant="inline" color="primary" href={model.url} target="_blank" rel="noreferrer">
                {model.credit}
            </Button>
        </Text>
    );
}

/**
 * What the microphone's popover says of the speech model: what Download fetches and that it stays on this computer, the progress of a download, why
 * the last one failed, and once it is installed, a way to remove it. `onDictate` starts a dictation once the model is ready.
 */
export function DictationSetup({ onDictate }: { onDictate: () => void }) {
    const { state } = dictation;

    if (!state) return null;

    const { model, install } = state;

    switch (install.status) {
        case 'missing':
        case 'failed':
            return (
                <div className={styles.setup}>
                    <Text variant="md" weight="medium">
                        Dictation
                    </Text>
                    <Text variant="sm">
                        Download {model.name} ({megabytes(model.size)}) to turn speech into text. Recognition runs on
                        this computer, and audio is never sent anywhere.
                    </Text>
                    <Credit model={model} />
                    {install.status === 'failed' && (
                        <Text variant="sm" color="danger" role="alert">
                            {install.detail}
                        </Text>
                    )}
                    <div className={styles.actions}>
                        <Button color="contrast" size="sm" autoFocus onPress={() => dictation.install()}>
                            {install.status === 'failed' ? 'Retry' : 'Download'}
                        </Button>
                    </div>
                </div>
            );
        case 'downloading': {
            const percent = install.total > 0 ? Math.floor((install.received / install.total) * 100) : 0;

            return (
                <div className={styles.setup}>
                    <Text variant="md" weight="medium">
                        Downloading {model.name}
                    </Text>
                    <ProgressBar
                        aria-label={`Downloading ${model.name}`}
                        value={install.received}
                        maxValue={Math.max(install.total, 1)}
                    />
                    <div className={styles.progressLine}>
                        <Text variant="sm" color="secondary">
                            {percent}% of {megabytes(install.total || model.size)}
                        </Text>
                        <Button variant="filling" color="secondary" size="sm" onPress={() => dictation.cancelInstall()}>
                            Cancel
                        </Button>
                    </div>
                </div>
            );
        }
        case 'ready':
            return (
                <div className={styles.setup}>
                    <Text variant="md" weight="medium">
                        {model.name}
                    </Text>
                    <Text variant="sm" color="secondary">
                        Installed on this computer, {megabytes(model.size)}
                    </Text>
                    <Credit model={model} />
                    <div className={styles.actions}>
                        <Button variant="filling" color="danger" size="sm" onPress={() => dictation.remove()}>
                            Remove model
                        </Button>
                        <Button color="contrast" size="sm" autoFocus isDisabled={dictation.busy} onPress={onDictate}>
                            Dictate
                        </Button>
                    </div>
                </div>
            );
        default:
            return (
                <div className={styles.setup}>
                    <Text variant="sm">{install.detail}</Text>
                </div>
            );
    }
}
