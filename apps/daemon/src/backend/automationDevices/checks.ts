import type { AutomationAgentReadiness, AutomationCheck } from '@clowdy/protocol';

/** The answers of the checks of a device, built the same way where the device gives them and where Cloud completes them. */
type Reason = AutomationCheck['reason'];

/** Names shown to people have no control character and are not long. */
export const shownName = (text: string): string => text.replace(/\p{Cc}/gu, ' ').slice(0, 200) || '?';

const check = (
    answer: AutomationCheck['answer'],
    reason: Reason,
    fixedBy: AutomationCheck['fixedBy'],
    subject?: string
): AutomationCheck => ({ answer, reason, fixedBy, ...(subject && { subject: shownName(subject) }) });

export const YES = check('yes', 'ready', 'nobody');
/** In order, with something worth knowing. */
export const yes = (reason: Reason, subject?: string) => check('yes', reason, 'nobody', subject);
export const no = (reason: Reason, fixedBy: AutomationCheck['fixedBy'], subject?: string) =>
    check('no', reason, fixedBy, subject);
export const unknown = (reason: Reason, fixedBy: AutomationCheck['fixedBy'], subject?: string) =>
    check('unknown', reason, fixedBy, subject);

/** The answer that needs somebody first: a no, then an unknown, then whichever yes says more. */
export function worst(checks: AutomationCheck[]): AutomationCheck {
    return (
        checks.find(({ answer }) => answer === 'no') ??
        checks.find(({ answer }) => answer === 'unknown') ??
        checks.find(({ reason }) => reason !== 'ready') ??
        YES
    );
}

/** What the agents together answer. Agents the work names must all do. Of those the device merely has, one is enough. */
export function checkOfAgents(agents: AutomationAgentReadiness[], areNamed: boolean): AutomationCheck {
    if (agents.length === 0) return no('no_agents', 'owner');
    if (!areNamed && agents.some(({ answer }) => answer === 'yes')) return YES;
    return worst(
        agents.map(({ answer, reason, name }) => (answer === 'yes' ? YES : check(answer, reason, 'owner', name)))
    );
}
