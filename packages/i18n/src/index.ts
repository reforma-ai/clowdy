import { getLocale } from './locale';

export { type AppLocale, baseLocale, getLocale, locales, resolveSupportedLocale, setLocale } from './locale';

export function formatDateTime(value: Date | number, options?: Intl.DateTimeFormatOptions, locale = getLocale()) {
    return new Intl.DateTimeFormat(locale, options).format(value);
}

export function formatRelativeTime(
    value: number,
    unit: Intl.RelativeTimeFormatUnit,
    options?: Intl.RelativeTimeFormatOptions,
    locale = getLocale()
) {
    return new Intl.RelativeTimeFormat(locale, options).format(value, unit);
}

export function formatList(values: Iterable<string>, options?: Intl.ListFormatOptions, locale = getLocale()) {
    return new Intl.ListFormat(locale, options).format(values);
}

export function selectPlural(value: number, options?: Intl.PluralRulesOptions, locale = getLocale()) {
    return new Intl.PluralRules(locale, options).select(value);
}
