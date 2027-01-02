/** A few places for each key. Who finds none waits, and the one that waited longest gets the next. */
export class Turns {
    private readonly taken = new Map<string, number>();
    private readonly waiting = new Map<string, (() => void)[]>();
    private isClosed = false;

    constructor(private readonly places: number) {}

    /** Answers how to give the place back. */
    async take(key: string): Promise<() => void> {
        if (this.isClosed) return () => {};
        const taken = this.taken.get(key) ?? 0;
        if (taken < this.places) this.taken.set(key, taken + 1);
        else
            await new Promise<void>(resolve => {
                this.waiting.set(key, [...(this.waiting.get(key) ?? []), resolve]);
            });
        let isBack = false;
        return () => {
            if (isBack) return;
            isBack = true;
            this.giveBack(key);
        };
    }

    isWaitedFor(key: string): boolean {
        return this.waiting.has(key);
    }

    /** Lets everybody go on, to see that it is over. */
    close(): void {
        this.isClosed = true;
        for (const resolve of [...this.waiting.values()].flat()) resolve();
        this.waiting.clear();
    }

    private giveBack(key: string): void {
        const [next, ...others] = this.waiting.get(key) ?? [];
        if (others.length > 0) this.waiting.set(key, others);
        else this.waiting.delete(key);
        // The place goes from hand to hand.
        if (next) return next();
        const left = (this.taken.get(key) ?? 1) - 1;
        if (left > 0) this.taken.set(key, left);
        else this.taken.delete(key);
    }
}
