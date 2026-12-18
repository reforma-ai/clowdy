import * as m from '@clowdy/i18n/messages';

import type { FolderRemovalPreview } from '@clowdy/protocol';

export function folderRemovalMessage(name: string, preview: FolderRemovalPreview, nextMain?: string): string {
    const count = preview.chatCount;
    const removal = nextMain
        ? m.desktop_settings_project_main_removed({ name, next: nextMain })
        : m.desktop_settings_remove_folder_from_space({ name });
    if (!count) return removal;

    const archive = m.desktop_settings_archive_removed_folder_chats({ count });
    return preview.archiveRetention === 'never'
        ? `${removal}. ${archive}`
        : `${removal}. ${archive} ${m.desktop_settings_folder_archive_retention({ days: preview.archiveRetention })}.`;
}
