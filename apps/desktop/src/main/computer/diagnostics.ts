/** Only predefined categories are retained; application names and result text are never stored. */
export type ComputerIssue = 'accessibility' | 'screen' | 'window' | 'helper' | 'other';

let lastIssue: ComputerIssue | undefined;

export function computerIssue(): ComputerIssue | undefined {
    return lastIssue;
}

export function computerHelperFailed(): void {
    lastIssue = 'helper';
}

export function recordComputerResult(name: string, result: unknown): void {
    if (typeof result !== 'object' || result === null) return;
    const value = result as { isError?: unknown; diagnostic?: unknown; observation?: unknown; content?: unknown };
    if (value.isError === true) {
        if (value.diagnostic === 'accessibility' || value.diagnostic === 'screen' || value.diagnostic === 'window')
            lastIssue = value.diagnostic;
        else lastIssue = 'other';
    } else if (value.isError !== true) {
        if (
            name === 'get_app_state' &&
            value.observation === 'window' &&
            (lastIssue === 'window' || lastIssue === 'accessibility')
        )
            lastIssue = undefined;
        if (
            (name === 'screenshot' || name === 'window_screenshot') &&
            lastIssue === 'screen' &&
            Array.isArray(value.content) &&
            value.content.some(item => typeof item === 'object' && item !== null && item.type === 'image')
        )
            lastIssue = undefined;
        if (lastIssue === 'helper' || lastIssue === 'other') lastIssue = undefined;
    }
}
