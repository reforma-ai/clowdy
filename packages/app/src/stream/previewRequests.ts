/** Image reads are optional background work. Share one origin-wide slot across Electron windows. */
interface Subscriber {
    resolve(blob: Blob): void;
    reject(error: unknown): void;
}

interface Job {
    scope: object;
    key: string;
    load: (signal: AbortSignal) => Promise<Blob>;
    subscribers: Set<Subscriber>;
    controller: AbortController;
    started: boolean;
}

const jobs = new Set<Job>();
const queue: Job[] = [];
let active = false;

function drain(): void {
    if (active) return;
    const job = queue.shift();
    if (!job) return;
    job.started = true;
    active = true;
    const run = () => job.load(job.controller.signal);
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    const result = locks
        ? locks.request('clowdy-background-image-read', { signal: job.controller.signal }, run)
        : Promise.resolve().then(run);
    void result
        .then(
            blob => job.subscribers.forEach(subscriber => subscriber.resolve(blob)),
            error => job.subscribers.forEach(subscriber => subscriber.reject(error))
        )
        .finally(() => {
            jobs.delete(job);
            active = false;
            drain();
        });
}

/** Share an image read; the last consumer cancelling also aborts a queued or active read. */
export function requestPreview(scope: object, key: string, load: (signal: AbortSignal) => Promise<Blob>) {
    let job = [...jobs].find(candidate => candidate.scope === scope && candidate.key === key);
    if (!job) {
        job = { scope, key, load, subscribers: new Set(), controller: new AbortController(), started: false };
        jobs.add(job);
        queue.push(job);
    }
    const selected = job;
    let subscriber!: Subscriber;
    const promise = new Promise<Blob>((resolve, reject) => {
        subscriber = { resolve, reject };
        selected.subscribers.add(subscriber);
    });
    drain();
    return {
        promise,
        cancel() {
            selected.subscribers.delete(subscriber);
            if (selected.subscribers.size !== 0) return;
            jobs.delete(selected);
            if (selected.started) selected.controller.abort();
            else {
                const index = queue.indexOf(selected);
                if (index >= 0) queue.splice(index, 1);
            }
        },
    };
}
