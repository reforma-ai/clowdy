import * as m from '@clowdy/i18n/messages';

import type { FolderRemovalPreview } from '@clowdy/protocol';

/** Show only the effects that the title and the Trash checkbox do not already describe. */
export function folderRemovalMessage(preview: FolderRemovalPreview, nextMain?: string): string | undefined {
    const mainChange = nextMain ? m.desktop_settings_project_main_removed({ next: nextMain }) : undefined;
    if (!preview.chatCount) return mainChange;

    return [
        ...(mainChange ? [`${mainChange}.`] : []),
        m.desktop_settings_archive_removed_folder_chats({ count: preview.chatCount }),
        ...(preview.archiveRetention === 'never'
            ? []
            : [`${m.desktop_settings_folder_archive_retention({ days: preview.archiveRetention })}.`]),
    ].join(' ');
}
