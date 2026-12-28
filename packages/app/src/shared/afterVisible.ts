/**
 * Runs `callback` once the page has been on screen for `ms` in a row, and returns what cancels it. Time in a hidden tab does not count: a phone
 * drops the connections of a tab in the background, and one that comes back gets the whole delay to restore them.
 */
export function afterVisible(callback: () => void, ms: number): () => void {
    const page = typeof document === 'undefined' ? undefined : document;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
        clearTimeout(timer);
        page?.removeEventListener('visibilitychange', arm);
    };
    const arm = () => {
        clearTimeout(timer);
        if (page?.visibilityState === 'hidden') return;
        timer = setTimeout(() => {
            cancel();
            callback();
        }, ms);
    };
    page?.addEventListener('visibilitychange', arm);
    arm();
    return cancel;
}
