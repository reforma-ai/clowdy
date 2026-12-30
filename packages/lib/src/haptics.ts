export type HapticStyle = 'light' | 'medium';
export type HapticTrigger = (style: HapticStyle) => void | Promise<void>;

let trigger: HapticTrigger | undefined;

/** Gives the app a device that can tap back. Without one `triggerHaptic` does nothing. Returns what takes it away. */
export function registerHaptics(next: HapticTrigger): () => void {
    trigger = next;
    return () => {
        if (trigger === next) trigger = undefined;
    };
}

/** A short tap under the finger. It only accompanies a gesture, so a failure is not reported. */
export function triggerHaptic(style: HapticStyle): void {
    try {
        void Promise.resolve(trigger?.(style)).catch(() => undefined);
    } catch {
        // The gesture has done its work already.
    }
}
