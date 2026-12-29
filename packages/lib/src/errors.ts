import * as m from '@clowdy/i18n/messages';

/** Trimmed non-empty string message, if present. */
export function readErrorMessage(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }

    const message = value.trim();

    return message || undefined;
}

/** Best-effort message from an thrown value; optional fallback when none is found. */
export function errorMessage(error: unknown, fallback?: string): string {
    const direct = readErrorMessage(error);

    if (direct) {
        return direct;
    }

    if (error instanceof Error) {
        const fromError = readErrorMessage(error.message);

        if (fromError) {
            return fromError;
        }
    }

    if (error != null && typeof error === 'object' && 'message' in error) {
        const fromRecord = readErrorMessage((error as { message?: unknown }).message);

        if (fromRecord) {
            return fromRecord;
        }
    }

    return fallback ?? m.common_unknown_error();
}
