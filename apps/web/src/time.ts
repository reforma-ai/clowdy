import { formatDateTime } from '@clowdy/i18n';

export const formatTime = (at: number) => formatDateTime(at, { dateStyle: 'medium', timeStyle: 'short' });
