import { formatDateTime, getLocale } from '@clowdy/i18n';
import { daemonMessages } from '@clowdy/i18n/daemon-messages';
import { messageDescriptorSchema, translateMessage } from '@clowdy/protocol';

const usageLimitKeys = new Set(['daemon_usage_limit', 'daemon_limit_far', 'daemon_limit_retry']);

/** Validate untrusted metadata at the display boundary, retaining the English fallback. */
export function i18nDaemon(fallback: string, descriptor?: unknown): string {
    const parsed = messageDescriptorSchema.safeParse(descriptor);
    return translateMessage(fallback, parsed.success ? parsed.data : undefined, (key, values) => {
        if (!Object.hasOwn(daemonMessages, key)) return undefined;
        const { format, inputs: required } = daemonMessages[key as keyof typeof daemonMessages];
        if (required.some(name => !Object.hasOwn(values ?? {}, name) || values?.[name] == null)) return undefined;

        const inputs = { ...values };
        if (usageLimitKeys.has(key)) {
            if (typeof inputs.until !== 'number' || !Number.isFinite(inputs.until)) return undefined;
            inputs.until = formatDateTime(inputs.until, { dateStyle: 'medium', timeStyle: 'short' });
        }
        const message = format as (
            values: Record<string, unknown>,
            options: { locale: ReturnType<typeof getLocale> }
        ) => string;
        return message(inputs, { locale: getLocale() });
    });
}

/** Works for command errors and thrown transport errors without altering their codes or messages. */
export function displayError(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
        return i18nDaemon(error.message, 'messageDescriptor' in error ? error.messageDescriptor : undefined);
    }
    return String(error);
}
