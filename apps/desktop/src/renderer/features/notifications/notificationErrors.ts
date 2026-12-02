import { toast } from '@clowdy/components/Toast';

let reported = false;
let waiting = false;

function showWhenFocused(): void {
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
    window.removeEventListener('focus', showWhenFocused);
    document.removeEventListener('visibilitychange', showWhenFocused);
    waiting = false;
    if (reported) return;
    reported = true;
    toast.warning({ message: "Couldn't show system notifications. Check your system notification settings" });
}

/** Keep the warning until the user can see it, and show it only once per session. */
export function reportNotificationFailure(): void {
    if (reported || waiting) return;
    waiting = true;
    window.addEventListener('focus', showWhenFocused);
    document.addEventListener('visibilitychange', showWhenFocused);
    showWhenFocused();
}

/** Report each explicit test failure when the app is visible. */
export function reportTestNotificationFailure(): void {
    const show = () => {
        if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
        window.removeEventListener('focus', show);
        document.removeEventListener('visibilitychange', show);
        toast.error({
            message:
                "Couldn't show the system notification. Check your system notification settings. Clowdy will use an in-app toast instead",
            timeout: 12_000,
        });
    };
    window.addEventListener('focus', show);
    document.addEventListener('visibilitychange', show);
    show();
}
