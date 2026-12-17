import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import {
    type AutopilotPolicy,
    defaultAutopilotPermissions,
    type GlobalPermissionPresetId,
    PERMISSION_PRESET_NAMES,
    resolveAutopilotTriage,
} from '@clowdy/protocol';

import { i18nDaemon } from '../../shared/i18nDaemon';

export interface AutopilotGitContext {
    isRepository: boolean;
    hasRemote: boolean;
    isWorktree: boolean;
    targetBranch?: string;
    baseBranch?: string;
}

export function autopilotModeTitle(level: string): string {
    if (level === 'full') return m.desktop_autopilot_mode_full();
    if (level === 'safe') return m.desktop_autopilot_mode_safe();
    return m.desktop_autopilot_mode_manual();
}

export function autopilotLevelLabel(level: string): string {
    if (level === 'full') return m.desktop_autopilot_full();
    if (level === 'safe') return m.desktop_autopilot_safe();
    return m.desktop_autopilot_manual();
}

export function autopilotModeDescription(level: string): string {
    if (level === 'full') return m.desktop_autopilot_tab_full_description();
    if (level === 'safe') return m.desktop_autopilot_tab_safe_description();
    return m.desktop_autopilot_tab_manual_description();
}

export function autopilotPermissionName(id: GlobalPermissionPresetId): string {
    if (id === 'ask') return m.desktop_settings_permission_ask();
    return i18nDaemon(PERMISSION_PRESET_NAMES[id], { key: `daemon_permission_${id.replaceAll('-', '_')}` });
}

export function autopilotPermissionDescription(id: GlobalPermissionPresetId): string {
    if (id === 'ask') return m.desktop_settings_permission_ask_desc();
    if (id === 'accept-edits') return m.desktop_settings_permission_edits_desc();
    if (id === 'auto') return m.desktop_settings_permission_auto_desc();
    return m.desktop_settings_permission_full_desc();
}

export function triageTags(triage: ReturnType<typeof resolveAutopilotTriage>): string[] {
    if (!triage.enabled) return [];
    const tags: string[] = [];
    if (triage.conflicts) tags.push(m.desktop_autopilot_triage_conflicts());
    if (triage.ci) tags.push(m.desktop_autopilot_triage_ci());
    if (triage.bots) tags.push(m.desktop_autopilot_triage_bots_short());
    if (triage.humans) tags.push(m.desktop_autopilot_triage_humans_short());
    if (triage.autoReply) tags.push(m.desktop_autopilot_auto_reply());
    return tags;
}

export function triageSummaryLabel(triage: ReturnType<typeof resolveAutopilotTriage>): string {
    if (!triage.enabled) return m.desktop_conversation_off();
    if (triage.conflicts && triage.ci && triage.bots && triage.humans) {
        return triage.autoReply ? m.desktop_autopilot_triage_all_auto_reply() : m.desktop_autopilot_triage_all();
    }
    return triageTags(triage).join(', ');
}

function joinClauses(parts: readonly string[]): string {
    return new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' }).format(parts);
}

function capitalizeSentence(text: string): string {
    const [first, ...rest] = [...text];
    return first ? `${first.toLocaleUpperCase(getLocale())}${rest.join('')}` : text;
}

function reviewClause(policy: AutopilotPolicy): string | undefined {
    if (policy.review.code && policy.review.visual) return m.desktop_autopilot_summary_review_both();
    if (policy.review.code) return m.desktop_autopilot_summary_review_code();
    if (policy.review.visual) return m.desktop_autopilot_summary_review_visual();
    return undefined;
}

function deliveryClause(policy: AutopilotPolicy, gitContext?: AutopilotGitContext): string | undefined {
    if (gitContext && !gitContext.isRepository) return undefined;
    const showRemote = gitContext ? gitContext.hasRemote : true;
    const showMergeCheckout = gitContext ? gitContext.isWorktree : true;

    if (policy.delivery.mode === 'none') {
        return m.desktop_autopilot_summary_none();
    }
    if (policy.delivery.mode === 'merge-checkout' && showMergeCheckout) {
        return m.desktop_autopilot_summary_merge({ branch: gitContext?.targetBranch || 'main' });
    }
    if (policy.delivery.mode === 'pr' && showRemote) {
        const triage = resolveAutopilotTriage(policy.delivery.triage);
        const base = triage.mergeWhenReady
            ? m.desktop_autopilot_summary_pr_merge()
            : m.desktop_autopilot_summary_pr({ branch: gitContext?.baseBranch || 'main' });
        if (!triage.enabled) return base;
        if (triage.conflicts && triage.ci && triage.bots && triage.humans) {
            return triage.autoReply
                ? m.desktop_autopilot_summary_pr_triage_all_reply({ base })
                : m.desktop_autopilot_summary_pr_triage_all({ base });
        }
        const items: (string | undefined)[] = [
            triage.conflicts ? m.desktop_autopilot_summary_triage_conflicts() : undefined,
            triage.ci ? m.desktop_autopilot_summary_triage_ci() : undefined,
            triage.bots ? m.desktop_autopilot_summary_triage_bots() : undefined,
            triage.humans ? m.desktop_autopilot_summary_triage_humans() : undefined,
            triage.autoReply ? m.desktop_autopilot_summary_triage_auto_reply() : undefined,
        ];
        const activeItems = items.filter((item): item is string => item !== undefined);
        return activeItems.length > 0
            ? m.desktop_autopilot_summary_pr_triage_list({ base, items: joinClauses(activeItems) })
            : base;
    }
    return m.desktop_autopilot_summary_keep();
}

export function formatAutopilotPolicySummary(policy: AutopilotPolicy, gitContext?: AutopilotGitContext): string {
    const permissions = policy.permissions ?? defaultAutopilotPermissions(policy.level);
    const permissionPhrase = m.desktop_autopilot_summary_permissions({
        permission: autopilotPermissionName(permissions),
    });
    const rawClauses: (string | undefined)[] = [
        policy.grill ? m.desktop_autopilot_summary_clarifies() : undefined,
        reviewClause(policy),
        deliveryClause(policy, gitContext),
    ];
    const clauses = rawClauses.filter((clause): clause is string => clause !== undefined);

    if (clauses.length === 0) {
        return permissionPhrase;
    }
    return `${capitalizeSentence(joinClauses(clauses))}. ${permissionPhrase}.`;
}
