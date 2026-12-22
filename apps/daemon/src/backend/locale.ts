import { BackendError } from './errors';

export type MailLocale = 'en' | 'es' | 'ru';
export function explicitLocale(value: unknown): MailLocale | undefined {
    if (value === undefined) return undefined;
    if (value === 'en' || value === 'es' || value === 'ru') return value;
    throw new BackendError('invalid', 'Unsupported locale');
}
/** Invalid or unsupported ranges never replace a stored account preference. */
export function headerLocale(header: string | null): MailLocale | undefined {
    const candidates = (header ?? '').split(',').flatMap((entry, index) => {
        const match = /^\s*([a-z]{2,3}(?:-[a-z0-9]{2,8})*)\s*(?:;\s*q=(0(?:\.\d{1,3})?|1(?:\.0{1,3})?))?\s*$/i.exec(
            entry
        );
        if (!match) return [];
        const locale = match[1]!.split('-')[0]!.toLowerCase();
        const quality = Number(match[2] ?? 1);
        return quality > 0 && ['en', 'es', 'ru'].includes(locale)
            ? [{ locale: locale as MailLocale, quality, index }]
            : [];
    });
    return candidates.sort((a, b) => b.quality - a.quality || a.index - b.index)[0]?.locale;
}
