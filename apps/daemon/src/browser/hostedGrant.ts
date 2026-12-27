import type { CloudExecutionGrant } from '../actor';

/** One eagerly initiated grant, with independent execution and presentation owners. */
export class SharedHostedGrant {
    private owners = 1;
    private grant?: CloudExecutionGrant;
    private executionReleased = false;
    readonly ready: Promise<CloudExecutionGrant>;
    constructor(acquire: () => Promise<CloudExecutionGrant>) {
        try {
            this.ready = acquire();
        } catch (error) {
            this.ready = Promise.reject(error);
        }
        this.ready = this.ready.then(grant => {
            this.grant = grant;
            if (!this.owners) grant.release();
            return grant;
        });
        void this.ready.catch(() => undefined);
    }
    releaseExecution(): void {
        if (this.executionReleased) return;
        this.executionReleased = true;
        this.release();
    }
    retain(): { ready: Promise<CloudExecutionGrant>; release(): void } {
        if (!this.owners) throw new Error('Hosted grant ended');
        this.owners++;
        let released = false;
        return {
            ready: this.ready,
            release: () => {
                if (released) return;
                released = true;
                this.release();
            },
        };
    }
    private release(): void {
        if (--this.owners === 0) this.grant?.release();
    }
}
