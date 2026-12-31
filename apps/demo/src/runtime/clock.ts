/* The time of the script. It stands still while nobody sees the demo, so a visitor who scrolls back finds the agents where they left them. */

const TICK_MS = 500;

let isSeen = true;
let wake: Array<() => void> = [];

function see(seen: boolean): void {
    isSeen = seen;
    if (!seen) return;

    for (const go of wake) go();
    wake = [];
}

/** Follows whether the demo is on the screen, inside the frame of a site as well. */
export function watchScreen(): void {
    let isNear = true;
    const update = () => see(isNear && document.visibilityState === 'visible');

    new IntersectionObserver(entries => {
        isNear = entries.at(-1)!.isIntersecting;
        update();
    }).observe(document.documentElement);
    document.addEventListener('visibilitychange', update);
    update();
}

export async function seconds(count: number): Promise<void> {
    for (let left = count * 1000; left > 0; left -= TICK_MS) {
        if (!isSeen) await new Promise<void>(resolve => wake.push(resolve));
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(left, TICK_MS)));
    }
}
