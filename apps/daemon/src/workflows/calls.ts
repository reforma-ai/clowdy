import type { WorkflowCall } from '@clowdy/protocol';

/**
 * The calls a run already holds, found by identity (spec section 6.2): the replay key and which occurrence of it a call is. Calls with the same key are
 * interchangeable, so the *k*-th invocation of a key in this evaluation is the *k*-th stored call with that key, by number, whatever the order in which
 * other calls were invoked or answered. A call invoked for the first time gets the next free number; one found again keeps its own.
 */
export class CallBook {
    private readonly byKey = new Map<string, WorkflowCall[]>();
    private readonly invoked = new Map<string, number>();
    private next = 0;

    constructor(calls: readonly WorkflowCall[]) {
        for (const call of calls) {
            const same = this.byKey.get(call.key);

            if (same) {
                same.push(call);
            } else {
                this.byKey.set(call.key, [call]);
            }

            this.next = Math.max(this.next, call.index + 1);
        }

        for (const same of this.byKey.values()) {
            same.sort((a, b) => a.index - b.index);
        }
    }

    /** The call this invocation is: the stored one with the same key and occurrence, if there is one. Every invocation counts as an occurrence. */
    claim(key: string): { occurrence: number; stored?: WorkflowCall } {
        const occurrence = this.invoked.get(key) ?? 0;

        this.invoked.set(key, occurrence + 1);

        return { occurrence, stored: this.at(key, occurrence) };
    }

    /**
     * The `occurrence`-th stored call with `key` (0 is the first), without counting an invocation. A resume reads the old run this way: the new run's
     * occurrence is the identity, including after a restart that already copied the earlier ones.
     */
    at(key: string, occurrence: number): WorkflowCall | undefined {
        return this.byKey.get(key)?.[occurrence];
    }

    /** The next unclaimed matching pooled call, preserving its recorded random selection on restart. */
    nextMatching(matches: (call: WorkflowCall) => boolean, occurrences: CallBook = this): WorkflowCall | undefined {
        let found: WorkflowCall | undefined;
        for (const [key, same] of this.byKey) {
            const call = same[occurrences.invoked.get(key) ?? 0];
            if (call && matches(call) && (!found || call.index < found.index)) found = call;
        }
        return found;
    }

    /** The number of a call that no stored call stands for. */
    takeIndex(): number {
        const index = this.next;

        this.next += 1;

        return index;
    }

    /** How many stored calls that succeeded no invocation asked for (a script that asks other questions than its history holds). */
    unusedSucceeded(): number {
        let unused = 0;

        for (const [key, same] of this.byKey) {
            const asked = this.invoked.get(key) ?? 0;

            unused += same.slice(asked).filter(call => call.state === 'succeeded').length;
        }

        return unused;
    }
}
