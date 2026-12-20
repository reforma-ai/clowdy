import * as m from '@clowdy/i18n/messages';

export function activitySummary({
    working,
    unread,
    attention,
    drafts,
}: {
    working: number;
    unread: number;
    attention: number;
    drafts: number;
}): string {
    return [
        working > 0 && m.desktop_settings_activity_agent_count({ count: working }),
        unread > 0 && m.desktop_settings_activity_unread_count({ count: unread }),
        attention > 0 && m.desktop_settings_activity_waiting_count({ count: attention }),
        drafts > 0 && m.desktop_settings_activity_draft_count({ count: drafts }),
    ]
        .filter(Boolean)
        .join(', ');
}
