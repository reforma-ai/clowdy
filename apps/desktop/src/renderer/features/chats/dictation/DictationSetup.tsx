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

/** How far a download is: `3% (12 MB of 671 MB)`. */
export function downloadLegend(received: number, total: number): string {
    const percent = total > 0 ? Math.floor((received / total) * 100) : 0;
    const done = `${Math.round(received / 1_000_000)} MB`;

    return `${percent}% (${done} of ${megabytes(total)})`;
}

/** The model's maker and license, linked to the model card: a line of its own, or `inline` inside another line of text. */
export function Credit({ model, inline = false }: { model: SpeechModelInfo; inline?: boolean }) {
    const credit = (
        <>
            {'Model by '}
            <Button variant="inline" color="primary" href={model.url} target="_blank" rel="noreferrer">
                {model.credit}
            </Button>
        </>
    );

    if (inline) return credit;

    return (
        <Text variant="xs" color="secondary">
            {credit}
        </Text>
    );
}

/**
 * What the microphone's popover says of the speech model: what Download fetches and that it stays on this computer, the progress of a download, why
 * the last one failed, and once it is installed, the way to Settings > Dictation, where the model is removed and the microphone chosen. `onDictate`
 * starts a dictation once the model is ready; `onOpenSettings` opens that page.
 */
export function DictationSetup({ onDictate, onOpenSettings }: { onDictate: () => void; onOpenSettings: () => void }) {
    const settings = (
        <Button variant="filling" color="secondary" size="sm" onPress={onOpenSettings}>
            Settings
        </Button>
    );

    const { state } = dictation;

    if (!state) return null;

    const { model, install } = state;

    switch (install.status) {
        case 'missing':
        case 'failed':
            return (
                <div className={styles.setup}>
                    <div className={styles.intro}>
                        <Text variant="md" weight="medium">
                            Dictation
                        </Text>
                        <Text variant="sm">
                            Download {model.name} ({megabytes(model.size)}) to turn speech into text. Recognition runs
                            on this computer, and audio is never sent anywhere.
                        </Text>
                    </div>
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
                        {settings}
                    </div>
                </div>
            );
        case 'downloading': {
            const total = install.total || model.size;

            return (
                <div className={styles.setup}>
                    <Text variant="md" weight="medium">
                        Downloading {model.name}
                    </Text>
                    <div className={styles.progress}>
                        <ProgressBar
                            aria-label={`Downloading ${model.name}`}
                            value={install.received}
                            maxValue={Math.max(total, 1)}
                        />
                        <Text variant="sm" color="secondary">
                            {downloadLegend(install.received, total)}
                        </Text>
                    </div>
                    <div className={styles.actions}>
                        <Button variant="filled" color="secondary" size="sm" onPress={() => dictation.cancelInstall()}>
                            Cancel
                        </Button>
                    </div>
                </div>
            );
        }
        case 'ready':
            return (
                <div className={styles.setup}>
                    <div className={styles.intro}>
                        <Text variant="md" weight="medium">
                            {model.name}
                        </Text>
                        <Text variant="sm" color="secondary">
                            Installed on this computer, {megabytes(model.size)}
                        </Text>
                    </div>
                    <Credit model={model} />
                    <div className={styles.actions}>
                        <Button color="contrast" size="sm" autoFocus isDisabled={dictation.busy} onPress={onDictate}>
                            Dictate
                        </Button>
                        {settings}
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
