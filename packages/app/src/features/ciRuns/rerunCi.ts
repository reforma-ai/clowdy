import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { displayError } from '../../shared/i18nDaemon';

/** Starts the failed jobs again, and says so when they did not start. */
export async function rerunCi(start: () => Promise<void>): Promise<void> {
    try {
        await start();
    } catch (error) {
        toast.error({ title: m.desktop_ci_rerun_failed(), message: displayError(error) });
    }
}
