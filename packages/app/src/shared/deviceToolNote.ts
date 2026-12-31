import * as m from '@clowdy/i18n/messages';

/** Known catalog notices have no message descriptor in the device tools contract. Keep unknown notices intact. */
export function deviceToolNote(note: string): string {
    if (note === 'Docker Desktop has its own license terms and may require administrator rights')
        return m.desktop_tools_note_docker();
    if (note === 'Requires administrator rights') return m.desktop_tools_note_admin();
    if (note === 'May require administrator rights') return m.desktop_tools_note_admin_may();
    return note;
}
