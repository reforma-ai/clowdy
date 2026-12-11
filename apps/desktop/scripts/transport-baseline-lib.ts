/**
 * Pure helpers of the transport baseline (`check-transport-baseline.ts`): a seeded random source, the synthetic populated data,
 * and percentiles; the latency proxy is in `transport-baseline-proxy.ts`. Nothing here reads the app's data or contacts anything beyond loopback.
 */
/** mulberry32: the same seed gives the same sequence on every machine. */
export function createRandom(seed: number): () => number {
    let state = seed >>> 0;

    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Nearest-rank percentile of the values (0 < p <= 100); `null` for no values. */
export function percentile(values: readonly number[], p: number): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.ceil((p / 100) * sorted.length);

    return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] as number;
}

export interface Summary {
    n: number;
    p50: number | null;
    p95: number | null;
    max: number | null;
}

export function summarize(values: readonly number[]): Summary {
    const round = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);

    return {
        n: values.length,
        p50: round(percentile(values, 50)),
        p95: round(percentile(values, 95)),
        max: round(values.length ? Math.max(...values) : null),
    };
}

export interface SyntheticItem {
    seq: number;
    kind: 'user' | 'assistant' | 'tool';
    text: string;
}

export interface SyntheticChat {
    id: string;
    size: 'short' | 'medium' | 'large';
    items: SyntheticItem[];
}

export interface SyntheticPlace {
    projectId: string;
    folderId: string;
    workspaceId?: string;
}

export interface SyntheticDataset {
    projects: string[];
    places: SyntheticPlace[];
    chats: SyntheticChat[];
}

export const CHAT_SIZES = { short: 20, medium: 300, large: 2000 } as const;

const WORDS = 'the agent reads files runs tests and reports what changed in the branch with a short summary'.split(' ');

function words(random: () => number, count: number): string {
    return Array.from({ length: count }, () => WORDS[Math.floor(random() * WORDS.length)]).join(' ');
}

/**
 * Projects (spaces) with a main checkout and worktrees each, and chats of three history sizes per project. Tool output is
 * the long tail: about one item in four is a tool result of 1 to 6 KB, as a run that reads files and runs tests produces.
 */
export function syntheticDataset(seed = 745, projects = 2, worktreesPerProject = 2): SyntheticDataset {
    const random = createRandom(seed);
    const projectIds = Array.from({ length: projects }, (_, index) => `prj_fixture${index}`);
    const places = projectIds.flatMap(projectId => [
        { projectId, folderId: `${projectId}_folder` },
        ...Array.from({ length: worktreesPerProject }, (_, index) => ({
            projectId,
            folderId: `${projectId}_folder`,
            workspaceId: `${projectId}_wt${index}`,
        })),
    ]);
    const chats = projectIds.flatMap(projectId =>
        (Object.keys(CHAT_SIZES) as (keyof typeof CHAT_SIZES)[]).map(size => ({
            id: `${projectId}_${size}`,
            size,
            items: Array.from({ length: CHAT_SIZES[size] }, (_, index): SyntheticItem => {
                const roll = random();
                const kind = index % 10 === 0 ? 'user' : roll < 0.25 ? 'tool' : 'assistant';
                const count = kind === 'tool' ? 150 + Math.floor(random() * 800) : 10 + Math.floor(random() * 120);

                return { seq: index + 1, kind, text: words(random, count) };
            }),
        }))
    );

    return { projects: projectIds, places, chats };
}

/** One cell of the renderer baseline, as the runner hands it to the page (`transport-baseline-page.tsx`). */
export interface RendererCell {
    name: string;
    base: string;
    samples: number;
    loaded: boolean;
    seed: number;
    places: SyntheticPlace[];
    chats: string[];
    /** Cells that measure a dropped tunnel instead of foreground load. */
    reconnect?: boolean;
    /**
     * How a chat is opened: `page` is the candidate (`RunStream` asks `?history=page`, the latest 200 rows), `full` the stage 1 to 2
     * behavior simulated on the same code (`RunStream` over a transport without `getHistory`: the whole history, `?after=0`).
     */
    open: 'page' | 'full';
    /** Foreground samples hold the SSE feed: the daemon keeps its frames back until the samples end. */
    feedHeld?: boolean;
    /** A bulk download held open (`held`) or repeated 1 MiB downloads (`download`) runs beside the foreground samples. */
    bulk?: 'held' | 'download';
}

export interface RequestTiming {
    op: string;
    total: number;
    schedulerQueue: number;
    /** Chromium's wait before the request went out, preflight included, connect excluded. */
    browserStall: number | null;
    connect: number | null;
    ttfb: number | null;
    body: number | null;
    server: number | null;
    /** Encoded body bytes Chromium recorded for the request, when it exposes them. */
    bytes: number | null;
    /** Rows a chat open returned. */
    rows?: number;
}

export interface RendererCellResult {
    name: string;
    foreground: RequestTiming[];
    background: RequestTiming[];
    eventDelays: number[];
    sendToEvent: number[];
    feedConnect: number[];
    reconnect: { feedMs: number; healthMs: number }[];
    /** Chromium's `nextHopProtocol` of the measured requests. */
    protocols: string[];
    errors: string[];
    /** Background reads that failed (a deadline, a full queue): expected under a held Git remote, so not an error of the cell. */
    backgroundFailures: Record<string, number>;
    /** A chat reopened from the cache: time to ready and the requests it made (0 expected). */
    reopen: { total: number; requests: number }[];
    /** After a dropped link: the feed back, then every held stream reloaded (what the app does after a resync). */
    recovery: { feedMs: number; reloadMs: number; reloadBytes: number | null }[];
    /** A held feed: frames sent while it was held, delivered after release, and the time from release to the last one. */
    heldFeed?: { sent: number; delivered: number; lastAfterReleaseMs: number };
    /** The bulk probe: requests started, finished, cancelled, and the second download's admission after the first was cancelled. */
    bulk?: { completed: number; bytes: number; secondAfterCancelMs: number | null; secondQueuedMs: number | null };
}
