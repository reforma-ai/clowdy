import { toast } from '@clowdy/components/Toast';
import { ACTIVE_RUN_STATUSES } from '@clowdy/protocol';
import { useMemo, useRef } from 'react';

import { backends } from './backendsStore';
import { chatMachineBlock } from './sharedChatMachines';

import type {
    ApprovalDecision,
    BackendChat,
    BackendChatCommand,
    BackendMachineView,
    RunStatus,
    StreamItem,
} from '@clowdy/protocol';

/** The backend route of one shared chat; every action names the chat's own Space and ID, never a machine. */
export function chatPath(chat: Pick<BackendChat, 'spaceId' | 'id'>): string {
    return `/v1/spaces/${encodeURIComponent(chat.spaceId)}/chats/${encodeURIComponent(chat.id)}`;
}

/**
 * Whether the member may ask the backend for a routed operation of the chat now: the chat is made and its machine is in the
 * member's directory, online and advertises the operation. The backend still decides, and checks again before delivery.
 */
export function chatActionAllowed(
    chat: Pick<BackendChat, 'state' | 'spaceId'>,
    machine: BackendMachineView | undefined,
    op: 'chat.cancel' | 'chat.respond'
): boolean {
    return chat.state === 'ready' && machine !== undefined && !chatMachineBlock(machine, chat.spaceId, op);
}

/** The run of the chat is going or waits, so Stop means something. */
export function chatRunActive(chat: Pick<BackendChat, 'runStatus'>): boolean {
    return chat.runStatus !== null && ACTIVE_RUN_STATUSES.includes(chat.runStatus as RunStatus);
}

/**
 * Command IDs per action content: a retry of the same action reuses its ID, so a lost answer never acts twice, and another
 * content gets a fresh one (the backend refuses a reused ID with other content).
 */
export function useCommandIds() {
    const ids = useRef(new Map<string, string>());
    return useMemo(
        () => ({
            of(content: string): string {
                let id = ids.current.get(content);
                if (!id) {
                    id = crypto.randomUUID();
                    ids.current.set(content, id);
                }
                return id;
            },
            done(content: string): void {
                ids.current.delete(content);
            },
        }),
        []
    );
}

export function failureText(failure: unknown): string {
    return failure instanceof Error ? failure.message : String(failure);
}

interface ResponsesInput {
    connectionId: string;
    userId: string | undefined;
    chat: BackendChat | undefined;
    machine: BackendMachineView | undefined;
    items: StreamItem[];
}

/**
 * Answers to questions and decisions on approvals of a shared chat, through the backend's `responses` route. Offered only while
 * the member may use the chat's machine; otherwise the cards stay read-only. Only the machine's owner may allow a request for the
 * rest of the run, so the button is left out for anyone else rather than refused after a press.
 */
export function useSharedResponses({ connectionId, userId, chat, machine, items }: ResponsesInput): {
    items: StreamItem[];
    onAnswer?: (questionId: string, answer: string) => Promise<void>;
    onDecide?: (approvalId: string, decision: ApprovalDecision) => Promise<void>;
} {
    const ids = useCommandIds();
    const owner = machine !== undefined && machine.ownerUserId === userId;
    const allowed = chat !== undefined && chatActionAllowed(chat, machine, 'chat.respond');

    const shown = useMemo(
        () =>
            owner
                ? items
                : items.map(item =>
                      item.body.kind === 'approval' && item.body.decisions.includes('allow_always')
                          ? {
                                ...item,
                                body: {
                                    ...item.body,
                                    decisions: item.body.decisions.filter(decision => decision !== 'allow_always'),
                                },
                            }
                          : item
                  ),
        [items, owner]
    );

    return useMemo(() => {
        if (!allowed || !chat) return { items: shown };
        const respond = async (itemId: string, content: string, body: { answer?: string; decision?: string }) => {
            try {
                await backends.request<BackendChatCommand>(connectionId, 'POST', `${chatPath(chat)}/responses`, {
                    commandId: ids.of(content),
                    itemId,
                    ...body,
                });
                ids.done(content);
            } catch (failure) {
                // The card stays open for another try with the same command ID.
                toast.error({ message: failureText(failure) });
            }
        };
        const itemOf = (kind: 'question' | 'approval', id: string) =>
            shown.find(item =>
                item.body.kind === 'question'
                    ? kind === 'question' && item.body.questionId === id
                    : item.body.kind === 'approval' && kind === 'approval' && item.body.approvalId === id
            );
        return {
            items: shown,
            onAnswer: async (questionId: string, answer: string) => {
                const item = itemOf('question', questionId);
                if (item) await respond(item.id, `${item.id} answer:${answer}`, { answer });
            },
            onDecide: async (approvalId: string, decision: ApprovalDecision) => {
                const item = itemOf('approval', approvalId);
                if (item) await respond(item.id, `${item.id} decision:${decision}`, { decision });
            },
        };
    }, [allowed, chat, connectionId, ids, shown]);
}
