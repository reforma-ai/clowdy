import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { type OutboxFailure, onOutboxFailure } from './backendOutbox';

/** Refusals that come together (a Space the person lost, a task deleted with its comments) make one toast. */
const GATHER_MS = 300;

function showFailures(failures: readonly OutboxFailure[]): void {
    const [{ op, message }] = failures as [OutboxFailure];
    const count = failures.reduce((sum, { dropped }) => sum + 1 + dropped.length, 0);
    const texts = failures.flatMap(failure => [failure.op, ...failure.dropped]).flatMap(({ text }) => text || []);

    toast.error({
        title:
            count === 1
                ? m.desktop_connections_change_not_saved({ name: op.subject })
                : m.desktop_connections_changes_not_saved({ count }),
        message,
        ...(texts.length > 0 && {
            action: {
                label: m.desktop_connections_copy_text(),
                onPress: () => copyWithFeedback(texts.join('\n\n'), () => undefined),
            },
        }),
    });
}

/** Tells the person of every change a backend refused for good, with the words they wrote to take back. Returns the function that stops it. */
export function showOutboxFailures(): () => void {
    let gathered: OutboxFailure[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onOutboxFailure(failure => {
        gathered.push(failure);
        timer ??= setTimeout(() => {
            const failures = gathered;

            gathered = [];
            timer = undefined;
            showFailures(failures);
        }, GATHER_MS);
    });

    return () => {
        stop();
        clearTimeout(timer);
    };
}
