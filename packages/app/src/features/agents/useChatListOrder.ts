import { useEffect, useRef, useState } from 'react';

import { useProjectState, useProjectUi } from '../../stores';
import { folderById } from './agentTree';
import { chatWorktreeKey, type WorktreeCard } from './worktreeCards';

import type { Chat, ChatId } from '@clowdy/protocol';
import type { DragEvent } from 'react';

const CHAT_DRAG_TYPE = 'application/x-clowdy-chat-order';
const CARD_DRAG_TYPE = 'application/x-clowdy-worktree-order';
const CHAT_ROW = '[role="row"][data-depth]';
const ROW_OFFSET_PROP = '--reorder-offset';
const CARD_OFFSET_PROP = '--card-reorder-offset';
const MAX_GAP_BRIDGE_PX = 8;
type Position = 'before' | 'after';

interface Block {
    id: string;
    elements: HTMLElement[];
    top: number;
    bottom: number;
    middle: number;
    left: number;
    right: number;
    extent: number;
}

interface Preview {
    container: HTMLElement;
    collection: HTMLElement;
    offsetProperty: typeof ROW_OFFSET_PROP | typeof CARD_OFFSET_PROP;
    daemonId?: string;
    blocks: Block[];
}

function clearPreview(preview: Preview | null, committed = false) {
    if (!preview) return;
    for (const block of preview.blocks) {
        for (const element of block.elements) {
            // React will place these nodes at their new positions on a successful
            // drop. Do not animate the old offset against that new layout.
            if (committed) element.style.transition = 'none';
            element.style.removeProperty(preview.offsetProperty);
            delete element.dataset.reorderSource;
            if (committed) requestAnimationFrame(() => element.style.removeProperty('transition'));
        }
    }
}

interface DropTarget {
    targetId: ChatId;
    indicatorId: ChatId;
    position: Position;
    daemonId?: string;
}

/** A drop on a thread goes after its root's entire block of visible rows. */
function targetAt(event: DragEvent): DropTarget | null {
    const row = (event.target as Element).closest<HTMLElement>(CHAT_ROW);

    if (!row || !event.currentTarget.contains(row)) return null;

    let root = row;

    while (root.dataset.depth !== '0') {
        const previous = root.previousElementSibling;

        if (!(previous instanceof HTMLElement) || !previous.matches(CHAT_ROW)) return null;

        root = previous;
    }

    const targetId = root.dataset.key;

    if (!targetId) return null;

    const box = root.getBoundingClientRect();

    if (row === root && event.clientY < box.top + box.height / 2) {
        return { targetId, indicatorId: targetId, position: 'before' };
    }

    let last = root;

    for (
        let next = last.nextElementSibling;
        next instanceof HTMLElement && next.matches(CHAT_ROW);
        next = last.nextElementSibling
    ) {
        if (next.dataset.depth === '0') break;

        last = next;
    }

    return { targetId, indicatorId: last.dataset.key ?? targetId, position: 'after' };
}

export function useChatListOrder(
    chats: readonly Chat[],
    visibleChatId?: ChatId,
    cards: readonly WorktreeCard[] = [],
    shownCards: readonly WorktreeCard[] = cards,
    knownChats?: ReadonlyMap<ChatId, Chat>,
    places?: { canMove: (id: ChatId, key: string) => boolean; move: (id: ChatId, key: string) => void }
) {
    const ui = useProjectUi();
    const project = useProjectState();
    const { folders } = project.project;
    const source = useRef<ChatId | null>(null);
    const sourceDaemon = useRef<string | undefined>(undefined);
    const sourceElementRef = useRef<HTMLElement | null>(null);
    const [drop, setDrop] = useState<DropTarget | null>(null);
    const [placeDrop, setPlaceDrop] = useState<string>();
    const preview = useRef<Preview | null>(null);
    useEffect(() => () => clearPreview(preview.current), []);

    const siblingsOf = (id: ChatId) => {
        const chat = chats.find(candidate => candidate.id === id);

        if (!chat) return [];
        const workspace = ui.groupByWorktree
            ? (chatWorktreeKey(chat, cards) ?? cards.find(card => card.main && card.roots.includes(chat))?.key)
            : undefined;
        if (workspace)
            return chats.filter(
                candidate =>
                    (chatWorktreeKey(candidate, cards) ??
                        cards.find(card => card.main && card.roots.includes(candidate))?.key) === workspace
            );

        const cardFolders = cards.find(card => card.roots.includes(chat) || card.linkedChats?.includes(chat))
            ?.projectState?.project.folders;
        const folderId = folderById(cardFolders ?? folders, chat.folderId).id;
        return chats.filter(candidate => {
            const candidateFolders =
                cards.find(card => card.roots.includes(candidate) || card.linkedChats?.includes(candidate))
                    ?.projectState?.project.folders ?? folders;
            return (
                (!ui.groupByFolder || folderById(candidateFolders, candidate.folderId).id === folderId) &&
                (!ui.groupByWorktree || candidate.workspace === undefined)
            );
        });
    };

    const move = (id: ChatId, targetId: ChatId, position: Position) => {
        const siblings = siblingsOf(id).map(chat => chat.id);
        const from = siblings.indexOf(id);
        const target = siblings.indexOf(targetId);

        if (from < 0 || target < 0 || from === target) return;

        const at = target + (position === 'after' ? 1 : 0) - (from < target ? 1 : 0);

        if (at === from) return;

        const inGroup = new Set(siblings);

        siblings.splice(from, 1);
        siblings.splice(at, 0, id);

        // Replace just these sibling slots so a move within one folder preserves the flat list's other folders.
        let index = 0;

        const visible = chats.map(chat => (inGroup.has(chat.id) ? siblings[index++] : chat.id));
        const current = new Set(visible);
        const saved = new Set(ui.chatOrder);
        // Keep the slots of archived chats (across all loaded bindings) so restoring one recovers its place.
        const slots = [
            ...visible.filter(id => !saved.has(id)),
            ...ui.chatOrder.filter(id => project.chats.has(id) || (knownChats?.has(id) ?? false)),
        ];
        let next = 0;

        ui.setChatOrder(
            slots.map(id => (current.has(id) ? visible[next++] : id)),
            visibleChatId
        );
    };

    const cardSiblings = (id: string, daemonId = sourceDaemon.current) => {
        const card = shownCards.find(
            candidate => candidate.key === id && (daemonId === undefined || candidate.daemonId === daemonId)
        );
        return card && !card.main
            ? shownCards.filter(
                  candidate =>
                      !candidate.main && candidate.folder.id === card.folder.id && candidate.daemonId === card.daemonId
              )
            : [];
    };

    const moveCard = (id: string, targetId: string, position: Position, daemonId = sourceDaemon.current) => {
        const siblings = cardSiblings(id, daemonId).map(card => card.key);
        const from = siblings.indexOf(id);
        const to = siblings.indexOf(targetId);
        if (from < 0 || to < 0 || from === to) return;
        const inGroup = new Set(siblings);
        siblings.splice(from, 1);
        siblings.splice(to + (position === 'after' ? 1 : 0) - (from < to ? 1 : 0), 0, id);
        const aliases = new Map(
            cards.flatMap(card => (card.orderAliases ?? []).map(alias => [alias, card.key] as const))
        );
        const saved = [...new Set(ui.worktreeOrder.map(key => aliases.get(key) ?? key))];
        const known = new Set(saved);
        const cardKeys = [...new Set(cards.map(card => card.key))];
        const slots = [...saved, ...cardKeys.filter(key => !known.has(key))];
        let index = 0;
        const moved = slots.map(key => (inGroup.has(key) ? siblings[index++] : key));
        ui.markWorktreesMoved(
            cards
                .filter(
                    card =>
                        (daemonId === undefined || card.daemonId === daemonId) &&
                        (card.key === id || card.key === targetId)
                )
                .flatMap(card => [card.key, ...(card.orderAliases ?? [])])
        );
        ui.setWorktreeOrder([
            ...new Set(moved.flatMap(key => [key, ...(cards.find(card => card.key === key)?.orderAliases ?? [])])),
        ]);
    };

    // Measure in the list's coordinate space before applying transforms, so hit testing
    // does not follow the animated rows and remains stable while the list scrolls.
    const measure = (container: HTMLElement, cardDrag: boolean): Preview | null => {
        if (!source.current) return null;
        const daemonId = cardDrag ? sourceDaemon.current : undefined;
        const ids = new Set(
            cardDrag
                ? cardSiblings(source.current, daemonId).map(card => card.key)
                : siblingsOf(source.current).map(chat => chat.id)
        );
        const selector = cardDrag ? '[data-worktree-card]' : `${CHAT_ROW}[data-depth="0"]`;
        const roots = Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
            element =>
                ids.has((cardDrag ? element.dataset.worktreeCard : element.dataset.key) ?? '') &&
                (!cardDrag ||
                    daemonId === undefined ||
                    element.dataset.worktreeDaemon === undefined ||
                    element.dataset.worktreeDaemon === daemonId)
        );
        const sourceElement =
            (sourceElementRef.current && roots.includes(sourceElementRef.current)
                ? sourceElementRef.current
                : undefined) ??
            roots.find(element => (cardDrag ? element.dataset.worktreeCard : element.dataset.key) === source.current);
        const collection = sourceElement?.parentElement;
        if (!collection) return null;
        // Only siblings sharing a collection may move together.
        const siblings = roots.filter(element => element.parentElement === collection);
        const origin = container.getBoundingClientRect();
        const blocks = siblings.map(element => {
            const elements = [element];
            if (!cardDrag) {
                for (
                    let next = element.nextElementSibling;
                    next instanceof HTMLElement && next.matches(CHAT_ROW) && next.dataset.depth !== '0';
                    next = next.nextElementSibling
                )
                    elements.push(next);
            }
            const box = element.getBoundingClientRect();
            const last = elements[elements.length - 1]!.getBoundingClientRect();
            return {
                id: (cardDrag ? element.dataset.worktreeCard : element.dataset.key)!,
                elements,
                top: box.top - origin.top,
                bottom: last.bottom - origin.top,
                middle: box.top - origin.top + box.height / 2,
                left: box.left - origin.left,
                right: box.right - origin.left,
                extent: last.bottom - box.top,
            };
        });
        for (let i = 0; i < blocks.length - 1; i++) blocks[i]!.extent = blocks[i + 1]!.top - blocks[i]!.top;
        if (blocks.length > 1) {
            const previous = blocks[blocks.length - 2]!;
            const last = blocks[blocks.length - 1]!;
            // The list gap (and card margins) belongs to every moved unit,
            // including the last one, which has no following top to measure.
            last.extent += previous.extent - (previous.bottom - previous.top);
        }
        return blocks.some(block => block.extent <= 0)
            ? null
            : {
                  container,
                  collection,
                  offsetProperty: cardDrag ? CARD_OFFSET_PROP : ROW_OFFSET_PROP,
                  daemonId,
                  blocks,
              };
    };

    const previewTarget = (event: DragEvent, snapshot: Preview): DropTarget | null => {
        const origin = snapshot.container.getBoundingClientRect();
        const x = event.clientX - origin.left;
        const y = event.clientY - origin.top;
        const block = snapshot.blocks.find(
            block => x >= block.left && x <= block.right && y >= block.top && y <= block.bottom
        );
        if (block) {
            if (block.id === source.current) return null;
            return {
                targetId: block.id,
                indicatorId: block.id,
                position: y < block.middle ? 'before' : 'after',
                daemonId: snapshot.daemonId,
            };
        }
        // Keep the preview stable across the narrow flex gap between adjacent sibling blocks.
        for (let i = 0; i < snapshot.blocks.length - 1; i++) {
            const current = snapshot.blocks[i]!;
            const next = snapshot.blocks[i + 1]!;
            if (
                x >= Math.min(current.left, next.left) &&
                x <= Math.max(current.right, next.right) &&
                y > current.bottom &&
                y < next.top &&
                next.top - current.bottom <= MAX_GAP_BRIDGE_PX
            ) {
                if (current.id === source.current || next.id === source.current) return null;
                return {
                    targetId: current.id,
                    indicatorId: current.id,
                    position: 'after',
                    daemonId: snapshot.daemonId,
                };
            }
        }
        return null;
    };

    const showPreview = (snapshot: Preview, target: DropTarget | null) => {
        const blocks = snapshot.blocks;
        const from = blocks.findIndex(block => block.id === source.current);
        const to = blocks.findIndex(block => block.id === target?.targetId);
        if (from < 0) return;
        const ordered = [...blocks];
        const [moving] = ordered.splice(from, 1);
        const at = target && to >= 0 ? to + (target.position === 'after' ? 1 : 0) - (from < to ? 1 : 0) : from;
        ordered.splice(at, 0, moving!);
        let top = blocks[0]!.top;
        for (const block of ordered) {
            for (const element of block.elements) {
                element.style.setProperty(snapshot.offsetProperty, `${top - block.top}px`);
                if (block.id === source.current) element.dataset.reorderSource = '';
            }
            top += block.extent;
        }
    };

    const dropFor = (event: DragEvent) => {
        const snapshot = preview.current;
        if (source.current !== null && event.dataTransfer.types.includes(CARD_DRAG_TYPE)) {
            if (snapshot) return previewTarget(event, snapshot);
            const card = (event.target as Element).closest<HTMLElement>('[data-worktree-card]');
            const targetId = card?.dataset.worktreeCard;
            const targetDaemon = card?.dataset.worktreeDaemon;
            if (
                !card ||
                !targetId ||
                targetId === source.current ||
                (sourceDaemon.current !== undefined &&
                    targetDaemon !== undefined &&
                    targetDaemon !== sourceDaemon.current) ||
                !cardSiblings(source.current, sourceDaemon.current).some(candidate => candidate.key === targetId)
            )
                return null;
            const box = card.getBoundingClientRect();
            return {
                targetId,
                indicatorId: targetId,
                position: event.clientY < box.top + box.height / 2 ? ('before' as const) : ('after' as const),
                daemonId: sourceDaemon.current,
            };
        }
        if (source.current === null || !event.dataTransfer.types.includes(CHAT_DRAG_TYPE)) return null;

        if (snapshot) {
            const element = event.target as Element;
            const row = element.closest<HTMLElement>('[role="row"]');
            // The list can change while dragging. Use frozen coordinates only over the source collection and its measured rows.
            if (
                !snapshot.collection.contains(element) ||
                (row && !snapshot.blocks.some(block => block.elements.includes(row)))
            )
                return null;
            return previewTarget(event, snapshot);
        }

        const target = targetAt(event);

        return target &&
            target.targetId !== source.current &&
            siblingsOf(source.current).some(chat => chat.id === target.targetId)
            ? target
            : null;
    };

    const placeAt = (event: DragEvent<HTMLDivElement>) => {
        if (!source.current || !event.dataTransfer.types.includes(CHAT_DRAG_TYPE)) return undefined;
        const header = (event.target as Element).closest<HTMLElement>('[data-chat-move-place]');
        return header && event.currentTarget.contains(header) ? header.dataset.chatMovePlace : undefined;
    };

    const end = (committed = false) => {
        clearPreview(preview.current, committed);
        preview.current = null;
        source.current = null;
        sourceDaemon.current = undefined;
        sourceElementRef.current = null;
        setDrop(null);
        setPlaceDrop(undefined);
    };

    return {
        drop,
        placeDrop,
        startCard(event: DragEvent<HTMLElement>, key: string, daemonId?: string) {
            clearPreview(preview.current);
            preview.current = null;
            source.current = key;
            event.dataTransfer.setData(CARD_DRAG_TYPE, key);
            event.dataTransfer.effectAllowed = 'move';

            const card = event.currentTarget.closest<HTMLElement>('[data-worktree-card]');
            sourceDaemon.current = daemonId ?? card?.dataset.worktreeDaemon;
            sourceElementRef.current = card;
            if (card) {
                const box = card.getBoundingClientRect();
                event.dataTransfer.setDragImage(card, event.clientX - box.left, event.clientY - box.top);
            }
        },
        start(event: DragEvent<HTMLElement>, id: ChatId) {
            clearPreview(preview.current);
            preview.current = null;
            source.current = id;
            sourceDaemon.current = undefined;
            event.dataTransfer.setData(CHAT_DRAG_TYPE, id);
            event.dataTransfer.effectAllowed = 'move';

            const row = event.currentTarget.closest<HTMLElement>(CHAT_ROW);
            sourceElementRef.current = row;

            if (row) {
                const box = row.getBoundingClientRect();

                event.dataTransfer.setDragImage(row, event.clientX - box.left, event.clientY - box.top);
            }
        },
        handlers: {
            onDragOver(event: DragEvent<HTMLDivElement>) {
                const place = placeAt(event);
                if (place !== undefined) {
                    if (preview.current) showPreview(preview.current, null);
                    const accepted = source.current !== null && places?.canMove(source.current, place);
                    if (accepted) {
                        event.preventDefault();
                    }
                    event.dataTransfer.dropEffect = accepted ? 'move' : 'none';
                    setPlaceDrop(accepted ? place : undefined);
                    setDrop(null);
                    return;
                }
                setPlaceDrop(undefined);
                const isCard = event.dataTransfer.types.includes(CARD_DRAG_TYPE);
                const isChat = event.dataTransfer.types.includes(CHAT_DRAG_TYPE);
                if (source.current && (isCard || isChat)) preview.current ??= measure(event.currentTarget, isCard);
                const target = dropFor(event);
                if (preview.current) showPreview(preview.current, target);

                if (target) event.preventDefault();
                if (isCard || isChat) event.dataTransfer.dropEffect = target ? 'move' : 'none';

                setDrop(current =>
                    current?.indicatorId === target?.indicatorId &&
                    current?.position === target?.position &&
                    current?.daemonId === target?.daemonId
                        ? current
                        : target
                );
            },
            onDragLeave(event: DragEvent<HTMLDivElement>) {
                const next = event.relatedTarget;
                const box = event.currentTarget.getBoundingClientRect();
                const inside =
                    event.clientX >= box.left &&
                    event.clientX <= box.right &&
                    event.clientY >= box.top &&
                    event.clientY <= box.bottom;

                if (!(next instanceof Node && event.currentTarget.contains(next)) && !inside) {
                    if (preview.current) showPreview(preview.current, null);
                    setDrop(null);
                    setPlaceDrop(undefined);
                }
            },
            onDrop(event: DragEvent<HTMLDivElement>) {
                const place = placeAt(event);
                const id = source.current;
                if (place !== undefined) {
                    if (id && places?.canMove(id, place)) {
                        event.preventDefault();
                        places.move(id, place);
                    }
                    end();
                    return;
                }
                const target = dropFor(event);

                if (target && source.current !== null) {
                    event.preventDefault();
                    if (event.dataTransfer.types.includes(CARD_DRAG_TYPE))
                        moveCard(source.current, target.targetId, target.position);
                    else move(source.current, target.targetId, target.position);
                }

                end(Boolean(target));
            },
            onDragEnd: () => end(),
        },
    };
}
