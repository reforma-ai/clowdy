/** At most `size` works run at once; the others wait their turn, oldest first. */
export class Slots {
    #running = 0;
    readonly #waiting: Array<() => void> = [];

    constructor(readonly size: number) {}

    async run<T>(work: () => Promise<T>): Promise<T> {
        // A slot that frees hands itself to the oldest waiter, so `running` counts it still.
        if (this.#running >= this.size) await new Promise<void>(resolve => this.#waiting.push(resolve));
        else this.#running++;

        try {
            return await work();
        } finally {
            const next = this.#waiting.shift();

            if (next) next();
            else this.#running--;
        }
    }
}
