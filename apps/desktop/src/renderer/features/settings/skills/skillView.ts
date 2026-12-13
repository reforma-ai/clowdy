import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

export function tokenLabel(tokens: number): string {
    return m.desktop_token_count({ count: tokens, value: new Intl.NumberFormat(getLocale()).format(tokens) });
}
