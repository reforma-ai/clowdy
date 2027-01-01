import type { ChatCiRun, ChatId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/** What the last read of each chat gave, so a chat that is opened again shows its cards at once. */
const reads = new WeakMap<Transport, Map<ChatId, readonly ChatCiRun[]>>();

export const rememberedCiRuns = (transport: Transport, chatId: ChatId): readonly ChatCiRun[] | undefined =>
    reads.get(transport)?.get(chatId);

export function rememberCiRuns(transport: Transport, chatId: ChatId, runs: readonly ChatCiRun[]): void {
    const chats = reads.get(transport) ?? new Map<ChatId, readonly ChatCiRun[]>();

    if (runs.length > 0) chats.set(chatId, runs);
    else chats.delete(chatId);

    reads.set(transport, chats);
}

/** What the person did with a card: whether it stays open or closed, and the jobs whose steps they opened. */
export interface CardView {
    open?: boolean;
    jobs: ReadonlySet<string>;
}

const NEW_CARD: CardView = { jobs: new Set() };
const views = new Map<string, CardView>();
const MAX_VIEWS = 100;

export const cardViewOf = (id: string): CardView => views.get(id) ?? NEW_CARD;

export function rememberCardView(id: string, view: CardView): void {
    // The ones changed longest ago are let go.
    views.delete(id);
    views.set(id, view);

    if (views.size > MAX_VIEWS) views.delete(views.keys().next().value!);
}

/** What the person chose among the workflow runs of a card: one of them, the calls they opened in its graph and the job they chose there. */
export interface WorkflowView {
    workflow?: string;
    path: readonly string[];
    node?: string;
}

const NEW_WORKFLOW_VIEW: WorkflowView = { path: [] };
const workflowViews = new Map<string, WorkflowView>();

/** By the address of the CI, so a card in the chat and one in the side panel start alike. */
export const workflowViewOf = (url: string): WorkflowView => workflowViews.get(url) ?? NEW_WORKFLOW_VIEW;

export function rememberWorkflowView(url: string, view: WorkflowView): void {
    workflowViews.delete(url);
    workflowViews.set(url, view);

    if (workflowViews.size > MAX_VIEWS) workflowViews.delete(workflowViews.keys().next().value!);
}

/** Closes every remembered card in `ids` that was left open, keeping which jobs were expanded inside. */
export function collapseCardViews(ids: readonly string[]): void {
    for (const id of ids) {
        const view = views.get(id);
        if (view?.open) rememberCardView(id, { ...view, open: false });
    }
}
