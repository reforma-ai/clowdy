import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { automationRunOfPush } from '@clowdy/protocol';

import { automationsOf } from './AutomationsStore';
import { answeredText } from './text';
import { openRun } from './waitingRuns';

import type { AutomationRunDetail } from '@clowdy/protocol';
import type { NotificationTarget } from '../../bridge/bridge';
import type { RootStore } from '../../stores';

/** Opens what a notification is about: a run in its Space, or a chat. Returns the way to give up a run whose Space is not read yet. */
export function openNotification(root: RootStore, { projectId, chatId }: NotificationTarget): () => void {
    const run = automationRunOfPush({ projectId, chatId });
    if (!run) {
        root.activity.open(projectId, chatId);
        return () => {};
    }
    return openRun(root, run, {
        onOpen: uiProjectId => {
            void automationsOf(root, uiProjectId)
                ?.api.readRun(run.runId)
                .then(tellWhenOver)
                // The page of the run says itself that it could not be read.
                .catch(() => undefined);
        },
        onGone: () => toast.info({ title: m.automation_run_space_gone() }),
    });
}

/** The notification was for a question or a failure that may be settled by now. */
function tellWhenOver({ wait, state, answers }: AutomationRunDetail): void {
    if (wait?.for === 'person' || state === 'failed') return;
    const last = answers.find(answer => answer.state !== 'not_taken');
    toast.info({ title: m.automation_no_longer_waits(), ...(last && { message: answeredText(last) }) });
}
