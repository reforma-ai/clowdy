/** Frames that may be on their way, however long the round trip is. */
const MAX_FRAMES = 16;
/** Frames the first round trip may carry, before its length is known. */
const INITIAL_FRAMES = 3;
/** Bytes after which no other frame is sent, so a slow link never holds more than this and one frame. */
export const FRAME_WINDOW_BYTES = 1024 * 1024;
/** Extra round-trip time that means frames are queueing on the link, and time below which they are not. */
const QUEUEING_MS = 60;
const CLEAR_MS = 25;
/** How long the shortest round trip counts. A route can get longer, which is not queueing. */
const SHORTEST_MS = 10_000;

interface Sent {
    sequence: number;
    bytes: number;
    at: number;
}

/**
 * How many frames can be on the way to a viewer. One at a time would limit the rate to one per round trip, and too many
 * would queue on a slow link and show the past. So it grows while acknowledgements come as fast as the link allows, and
 * shrinks when they start to wait behind each other.
 */
export class FrameWindow {
    readonly #sent: Sent[] = [];
    #bytes = 0;
    #limit = INITIAL_FRAMES;
    #shortest = Number.POSITIVE_INFINITY;
    #shortestAt = 0;
    /** Frames sent before the last decrease say nothing about the smaller window. */
    #settling = 0;
    /** The window, rather than the page, held a frame back since the last change. */
    #limiting = false;

    constructor(private readonly now: () => number = () => performance.now()) {}

    get size(): number {
        return this.#sent.length;
    }

    get limit(): number {
        return this.#limit;
    }

    /** Whether another frame can be sent now. */
    get open(): boolean {
        const open = this.#sent.length < this.#limit && this.#bytes < FRAME_WINDOW_BYTES;
        if (!open) this.#limiting = true;
        return open;
    }

    sent(sequence: number, bytes: number): void {
        this.#sent.push({ sequence, bytes, at: this.now() });
        this.#bytes += bytes;
    }

    /** Settles this frame and the earlier ones. False for a frame that is not on its way. */
    acknowledge(sequence: number): boolean {
        const index = this.#sent.findIndex(frame => frame.sequence === sequence);
        if (index < 0) return false;
        const { at } = this.#sent[index]!;
        for (const { bytes } of this.#sent.splice(0, index + 1)) this.#bytes -= bytes;
        this.#adapt(sequence, this.now() - at);
        return true;
    }

    #adapt(sequence: number, roundTrip: number): void {
        const now = this.now();
        if (roundTrip <= this.#shortest || now - this.#shortestAt > SHORTEST_MS) {
            this.#shortest = roundTrip;
            this.#shortestAt = now;
        }
        const waited = roundTrip - this.#shortest;
        if (waited > QUEUEING_MS) {
            if (sequence <= this.#settling) return;
            this.#limit = Math.max(1, Math.floor(this.#limit * 0.7));
            this.#settling = this.#sent.at(-1)?.sequence ?? sequence;
            this.#limiting = false;
        } else if (waited < CLEAR_MS && this.#limiting && this.#limit < MAX_FRAMES) {
            this.#limit++;
            this.#limiting = false;
        }
    }
}
