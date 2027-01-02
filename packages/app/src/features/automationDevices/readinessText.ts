import * as m from '@clowdy/i18n/messages';

import type {
    AutomationAgentReadiness,
    AutomationCheck,
    AutomationCheckId,
    AutomationDeviceReadiness,
    AutomationReason,
} from '@clowdy/protocol';

export const CHECK_LABELS: Record<AutomationCheckId, () => string> = {
    organization: m.automation_readiness_organization,
    online: m.automation_readiness_online,
    agents: m.automation_readiness_agents,
    project: m.automation_readiness_project,
    git: m.automation_readiness_git,
};

const REASONS: Record<Exclude<AutomationReason, 'ready'>, (input: { subject: string }) => string> = {
    not_in_organization: m.automation_reason_not_in_organization,
    not_open: m.automation_reason_not_open,
    no_space_access: m.automation_reason_no_space_access,
    offline: m.automation_reason_offline,
    remote_off: m.automation_reason_remote_off,
    old_version: m.automation_reason_old_version,
    no_answer: m.automation_reason_no_answer,
    not_checked: m.automation_reason_not_checked,
    no_agents: m.automation_reason_no_agents,
    agent_missing: m.automation_reason_agent_missing,
    agent_signed_out: m.automation_reason_agent_signed_out,
    agent_unknown: m.automation_reason_agent_unknown,
    will_clone: m.automation_reason_will_clone,
    clone_denied: m.automation_reason_clone_denied,
    clone_unknown: m.automation_reason_clone_unknown,
    no_repository: m.automation_reason_no_repository,
    git_missing: m.automation_reason_git_missing,
    push_denied: m.automation_reason_push_denied,
    push_unknown: m.automation_reason_push_unknown,
    pull_requests_signed_out: m.automation_reason_pull_requests_signed_out,
    pull_requests_unknown: m.automation_reason_pull_requests_unknown,
    pull_requests_unsupported: m.automation_reason_pull_requests_unsupported,
    organization_git: m.automation_reason_organization_git,
    connection_broken: m.automation_reason_connection_broken,
    connection_no_pull_requests: m.automation_reason_connection_no_pull_requests,
};

const problemText = ({ reason, subject = '' }: Pick<AutomationCheck, 'reason' | 'subject'>) =>
    reason === 'ready' ? '' : REASONS[reason]({ subject });

const accountText = ({ name, account }: AutomationAgentReadiness) =>
    account === 'subscription'
        ? m.automation_readiness_account_subscription({ agent: name })
        : account === 'api-key'
          ? m.automation_readiness_account_api_key({ agent: name })
          : m.automation_readiness_account_other({ agent: name });

/** What one check says, a line for each fact. */
export function checkLines(
    check: AutomationDeviceReadiness['checks'][number],
    all: AutomationDeviceReadiness
): string[] {
    const own = problemText(check);
    if (check.id === 'agents' && all.agents.length > 0)
        return all.agents.map(agent =>
            agent.answer === 'yes' ? accountText(agent) : problemText({ reason: agent.reason, subject: agent.name })
        );
    if (check.id === 'git' && all.pullRequestAccounts.length > 0) {
        const logins = all.pullRequestAccounts.map(({ login, host }) =>
            host === 'github.com' ? login : `${login} (${host})`
        );
        return [own, m.automation_readiness_pull_requests_from({ logins: logins.join(', ') })].filter(Boolean);
    }
    if (own) return [own];
    if (check.id === 'organization') return [m.automation_reason_in_organization()];
    if (check.id === 'online') return [m.automation_reason_online()];
    if (check.id === 'project') return [m.automation_reason_project()];
    return [];
}

/** Who can put a check right, when somebody has to. */
export function fixerText(check: AutomationCheck, ownerName: string): string | undefined {
    if (check.answer === 'yes') return undefined;
    if (check.fixedBy === 'admin') return m.automation_readiness_fixed_by_admin();
    return check.fixedBy === 'owner' ? m.automation_readiness_fixed_by_owner({ owner: ownerName }) : undefined;
}

/** What stands in the way first: something missing, else something nobody could tell. */
export function problemOf({ checks }: AutomationDeviceReadiness): (AutomationCheck & { text: string }) | undefined {
    const problem = checks.find(check => check.answer === 'no') ?? checks.find(check => check.answer !== 'yes');
    return problem && { ...problem, text: problemText(problem) };
}

/** The device in one word: ready, not ready when something is known to be missing, else unknown. */
function readinessState({ ready, checks }: AutomationDeviceReadiness): 'ready' | 'not_ready' | 'unknown' {
    if (ready) return 'ready';
    return checks.some(check => check.answer === 'no') ? 'not_ready' : 'unknown';
}

export const readinessLabel = (readiness: AutomationDeviceReadiness): string =>
    ({
        ready: m.automation_readiness_ready,
        not_ready: m.automation_readiness_not_ready,
        unknown: m.automation_readiness_unknown,
    })[readinessState(readiness)]();
