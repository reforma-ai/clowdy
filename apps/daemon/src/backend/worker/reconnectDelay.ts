/** Retries at the first delay before it doubles: a backend that restarts is back within a second or two. */
const QUICK_RETRIES = 4;

/** The wait before each retry of a lost backend connection. */
export class ReconnectDelay {
    private tries = 0;

    constructor(
        private readonly minMs: number,
        private readonly maxMs: number
    ) {}

    next(): number {
        const doublings = Math.max(0, ++this.tries - QUICK_RETRIES);
        return Math.min(this.minMs * 2 ** doublings, this.maxMs);
    }

    reset(): void {
        this.tries = 0;
    }
}
