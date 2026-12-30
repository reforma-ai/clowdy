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

/** Closes every remembered card in `ids` that was left open, keeping which jobs were expanded inside. */
export function collapseCardViews(ids: readonly string[]): void {
    for (const id of ids) {
        const view = views.get(id);
        if (view?.open) rememberCardView(id, { ...view, open: false });
    }
}
