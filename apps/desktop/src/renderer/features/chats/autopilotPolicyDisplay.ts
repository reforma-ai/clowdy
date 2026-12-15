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

export function autopilotLevelLabel(level: string): string {
    if (level === 'full') return m.desktop_autopilot_full();
    if (level === 'safe') return m.desktop_autopilot_safe();
    return m.desktop_autopilot_manual();
}

export function autopilotLevelHint(level: string): string {
    if (level === 'full') return m.desktop_autopilot_hint_full();
    if (level === 'safe') return m.desktop_autopilot_hint_safe();
    return m.desktop_autopilot_hint_off();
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

export function formatAutopilotPolicySummary(policy: AutopilotPolicy, gitContext?: AutopilotGitContext): string {
    const permissions = policy.permissions ?? defaultAutopilotPermissions(policy.level);
    const parts: string[] = [autopilotPermissionName(permissions)];

    if (policy.grill) {
        parts.push(m.desktop_autopilot_grill());
    }
    if (policy.review.code) {
        parts.push(m.desktop_autopilot_code_review());
    }
    if (policy.review.visual) {
        parts.push(m.desktop_autopilot_visual_review());
    }

    const showDelivery = gitContext ? gitContext.isRepository : true;
    const showRemote = gitContext ? gitContext.hasRemote : true;
    const showMergeCheckout = gitContext ? gitContext.isWorktree : true;

    if (showDelivery) {
        const triage = resolveAutopilotTriage(policy.delivery.triage);
        if (policy.delivery.mode === 'merge-checkout' && showMergeCheckout) {
            parts.push(m.desktop_autopilot_merge_into({ branch: gitContext?.targetBranch || 'main' }));
        } else if (policy.delivery.mode === 'pr' && showRemote) {
            const base = triage.mergeWhenReady
                ? m.desktop_autopilot_open_and_auto_merge_pr()
                : m.desktop_autopilot_open_pr({ branch: gitContext?.baseBranch || 'main' });
            const triageText = triageTags(triage);
            parts.push(triageText.length > 0 ? `${base} (${triageSummaryLabel(triage)})` : base);
        } else {
            parts.push(m.desktop_autopilot_keep_here());
        }
    }

    return parts.join(', ');
}
