export const PROMOTED_SESSION_PREFIX = 'clowdy-promoted:';
export const MOVED_SESSION_PREFIX = 'clowdy-moved:';

/** The saved provider session is kept behind a marker until the first reconstructed turn succeeds. */
export function sessionReconstructionPrefix(sessionId: string | undefined): string | undefined {
    if (sessionId?.startsWith(PROMOTED_SESSION_PREFIX)) return PROMOTED_SESSION_PREFIX;
    if (sessionId?.startsWith(MOVED_SESSION_PREFIX)) return MOVED_SESSION_PREFIX;
    return undefined;
}
