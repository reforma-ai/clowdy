import { BackendError } from '../errors';

import type { AutomationRefusal, AutomationRefusalReason } from '@clowdy/protocol';

/** A refusal the app acts on: the reason is a word, and the message is for people. */
export const refusal = (
    reason: AutomationRefusalReason,
    message: string,
    more: Pick<AutomationRefusal, 'problems' | 'warnings' | 'currentVersion' | 'answer'> = {}
) => new BackendError(reason === 'document_invalid' ? 'invalid' : 'conflict', message, undefined, { reason, ...more });
