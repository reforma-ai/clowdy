/** Lifecycle policy shared by streams whose framing and socket ownership stay with their caller. */
export interface ReconnectingSocketOptions {
    connect: (signal: AbortSignal) => Promise<boolean>;
    disconnected?: () => void;
    /** False means the resource is gone permanently. */
    exists?: () => Promise<boolean | undefined>;
    gone?: () => void;
    diagnose?: () => Promise<number | undefined>;
    refreshToken?: () => Promise<boolean>;
    minDelay: number;
    maxDelay: number;
    sleep?: (ms: number) => Promise<void>;
}

export class ReconnectingSocket {
    readonly #options: ReconnectingSocketOptions;
    readonly #controller = new AbortController();
    #resume?: () => void;
    #authStopped = false;
    #wakePending = false;
    #credentials = 0;
    #refreshing = false;
    #refreshed = false;

    constructor(options: ReconnectingSocketOptions) {
        this.#options = options;
    }

    wake(): void {
        this.#wakePending = true;
        this.#resume?.();
    }

    /** Credentials changed: only revive a stopped or waiting stream. */
    setToken(): void {
        this.#credentials++;
        if (!this.#refreshing) this.#refreshed = false;
        this.#authStopped = false;
        this.wake();
    }

    close(): void {
        this.#controller.abort();
        this.#resume?.();
    }

    async run(): Promise<void> {
        const options = this.#options;
        const signal = this.#controller.signal;
        let delay = options.minDelay;

        while (!signal.aborted) {
            this.#wakePending = false;
            const credentials = this.#credentials;
            const opened = await options.connect(signal).catch(() => false);
            if (signal.aborted) return;
            options.disconnected?.();
            if (opened) {
                delay = options.minDelay;
                this.#refreshed = false;
            } else {
                const status = await options.diagnose?.().catch(() => undefined);
                if (signal.aborted) return;
                if (credentials !== this.#credentials) {
                    this.#refreshed = false;
                    continue;
                }
                if (status === 401 || status === 403) {
                    if (status === 401 && !this.#refreshed && options.refreshToken) {
                        this.#refreshed = true;
                        this.#refreshing = true;
                        const recovered = await options.refreshToken().catch(() => false);
                        this.#refreshing = false;
                        if (recovered) continue;
                    }
                    if (credentials !== this.#credentials) {
                        this.#refreshed = false;
                        continue;
                    }
                    this.#authStopped = true;
                }
                if (!this.#authStopped && options.exists && (await options.exists().catch(() => undefined)) === false) {
                    if (!signal.aborted) options.gone?.();
                    return;
                }
            }
            if (signal.aborted) return;
            while (this.#authStopped && !signal.aborted) await this.#wait();
            if (signal.aborted) return;
            if (!this.#wakePending) await this.#wait(delay);
            if (this.#wakePending) delay = options.minDelay;
            else delay = Math.min(delay * 2, options.maxDelay);
        }
    }

    #wait(ms?: number): Promise<void> {
        return new Promise(resolve => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = () => {
                clearTimeout(timer);
                if (this.#resume === finish) this.#resume = undefined;
                resolve();
            };
            this.#resume = finish;
            if (ms !== undefined) {
                if (this.#options.sleep) void this.#options.sleep(ms).then(finish);
                else timer = setTimeout(finish, ms);
            }
        });
    }
}
