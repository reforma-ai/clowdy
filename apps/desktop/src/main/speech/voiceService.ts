/** A recording owns its own VAD worker; it never occupies or cancels the recognizer. */
export interface VoiceWorker {
    postMessage: (message: { samples: Float32Array; addon: string; model: string }) => void;
    on(event: 'message', listener: (reply: { flags?: boolean[]; error?: string }) => void): unknown;
    on(event: 'exit', listener: () => void): unknown;
    kill: () => boolean;
}

interface Session {
    worker: VoiceWorker;
    pending?: { resolve: (flags: boolean[]) => void; reject: (error: Error) => void; count: number };
    idle?: ReturnType<typeof setTimeout>;
}

export class VoiceActivityService {
    private sessions = new Map<string, Session>();
    constructor(private readonly options: { addon: string; model: string; fork: () => VoiceWorker }) {}

    activity(owner: string, id: string, samples: Float32Array): Promise<boolean[]> {
        const key = `${owner}:${id}`;
        let session = this.sessions.get(key);
        if (!session) {
            if (this.sessions.size >= 2) return Promise.reject(new Error('Too many voice sessions'));
            const worker = this.options.fork();
            session = { worker };
            const current = session;
            this.sessions.set(key, session);
            worker.on('message', reply => {
                if (this.sessions.get(key) !== current || !current.pending) return;
                const pending = current.pending;
                current.pending = undefined;
                if (
                    reply.error ||
                    !Array.isArray(reply.flags) ||
                    reply.flags.length !== pending.count ||
                    reply.flags.some(flag => typeof flag !== 'boolean')
                ) {
                    pending.reject(new Error(reply.error ?? 'Invalid voice detector response'));
                    this.close(owner, id);
                } else {
                    pending.resolve(reply.flags);
                    clearTimeout(current.idle);
                    current.idle = setTimeout(() => this.close(owner, id), 30_000);
                    current.idle.unref?.();
                }
            });
            worker.on('exit', () => {
                if (this.sessions.get(key) === current) this.close(owner, id);
            });
        }
        if (session.pending) return Promise.reject(new Error('Voice detection is busy'));
        const current = session;
        clearTimeout(current.idle);
        return new Promise((resolve, reject) => {
            current.pending = { resolve, reject, count: samples.length / 512 };
            current.idle = setTimeout(() => this.close(owner, id), 10_000);
            current.idle.unref?.();
            try {
                current.worker.postMessage({ samples, addon: this.options.addon, model: this.options.model });
            } catch {
                this.close(owner, id);
            }
        });
    }

    close(owner: string, id: string): void {
        const key = `${owner}:${id}`;
        const session = this.sessions.get(key);
        if (!session) return;
        this.sessions.delete(key);
        clearTimeout(session.idle);
        session.pending?.reject(new Error('Voice detection ended'));
        session.worker.kill();
    }

    closeOwner(owner: string): void {
        for (const key of this.sessions.keys())
            if (key.startsWith(`${owner}:`)) this.close(owner, key.slice(owner.length + 1));
    }

    dispose(): void {
        for (const key of this.sessions.keys()) {
            const colon = key.indexOf(':');
            this.close(key.slice(0, colon), key.slice(colon + 1));
        }
    }
}
