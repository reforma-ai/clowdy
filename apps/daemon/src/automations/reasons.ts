import { CHECKOUT_REASONS } from './checkout';

import type { AutomationStepRun } from '@clowdy/protocol';
import type { StoredAutomationRun } from '../db/automationRuns';

/**
 * Why a run or a step failed, in words that may leave the device. An error of Git, of the system or of an agent can hold a folder, an address or a login, so only sentences
 * the engine makes itself go out as they are, and the rest says what kind of work it was. The whole error stays in the run on the device and in its log.
 */

const QUOTED = '"[^"\\n]{1,200}"';
const OWN = [
    /^Automation run exceeded its work time limit of \d+ ms$/,
    new RegExp(
        `^Script ${QUOTED} (?:timed out after \\d+ ms|exited with code (?:-?\\d+|unknown)|was interrupted by a restart, it may have done a part of its work)(?: \\(agent ${QUOTED} has no chat\\))?$`
    ),
    new RegExp(`^The chat was deleted or archived while step ${QUOTED} was open$`),
    new RegExp(`^(?:Chat|Parent chat) of agent ${QUOTED} was deleted$`),
    new RegExp(`^Step ${QUOTED} failed$`),
    /^The (?:agent|thread) (?:failed without saying why|was stopped)$/,
    /^Unknown delegation role: [\w.:-]{1,200}$/,
    /^No configured model is available for this role on this device: [\w .,:/()[\]+-]{1,2000}$/,
];

const KNOWN: [RegExp, string][] = [
    [/ENOSPC|no space left/i, 'The disk of the device is full'],
    [
        /authentication failed|could not read (?:username|password)|permission denied \(publickey|repository not found|access denied/i,
        'The device has no access to the repository',
    ],
    [
        /could not resolve host|connection (?:refused|timed out|reset)|network is unreachable/i,
        'The device could not reach the Git host',
    ],
];

const GENERAL: Record<'prepare' | AutomationStepRun['kind'], string> = {
    prepare: 'The device could not prepare the folder',
    script: 'The device could not run the script',
    agent: 'The agent failed. Its chat says why',
};

function shared(text: string, during: keyof typeof GENERAL, stated?: string): string {
    if (
        text === stated ||
        (Object.values(CHECKOUT_REASONS) as string[]).includes(text) ||
        OWN.some(pattern => pattern.test(text))
    )
        return text;
    // What an agent says of its own failure can be about anything, so nothing is read into it.
    const known = during === 'agent' ? undefined : KNOWN.find(([pattern]) => pattern.test(text));
    return known?.[1] ?? GENERAL[during];
}

export const stepReason = (step: AutomationStepRun & { error: string }, { runtimeState }: StoredAutomationRun) =>
    shared(step.error, step.kind, runtimeState.statedFailure);

export function runReason({ run, runtimeState }: StoredAutomationRun, error: string): string {
    // The reason of who cancelled it, or of the engine when it could not wait for the end.
    if (run.state === 'cancelled') return error;
    const failed = run.steps.find(step => step.error === error) ?? run.steps.find(step => step.state === 'failed');
    return shared(error, failed?.kind ?? 'prepare', runtimeState.statedFailure);
}
