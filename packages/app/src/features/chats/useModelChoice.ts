import { hasModelQuota } from '@clowdy/protocol';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useAgentModels, useAgents, useRootStore } from '../../stores';
import { isUsableProvider, providerAgents } from '../settings/providers/providerView';
import { perform } from './commands';
import { existingState, updateExisting } from './existingChatJournal';
import {
    balancedEngine,
    legalEffort,
    type ModelChoice,
    modelRow,
    readRemembered,
    remember,
    startingChoice,
    startingEngine,
    writeRemembered,
} from './modelSelection';

import type { Chat, Run } from '@clowdy/protocol';
import type { PickerProvider } from './ModelPicker';

/** What a chat, or an orchestrator run, says it runs on. A chat from before chats had a choice of their own says nothing: its run does. */
function choiceOf(source: Pick<Chat, 'engine' | 'model' | 'effort' | 'fast'> | undefined): ModelChoice | undefined {
    return source?.engine
        ? {
              engine: source.engine,
              ...(source.model && { model: source.model }),
              ...(source.effort && { effort: source.effort }),
              ...(source.fast && { fast: true }),
          }
        : undefined;
}

/** The same choice, as one string, to tell whether what the store holds has moved since a pick. */
const choiceKey = (choice: ModelChoice | undefined) =>
    choice ? [choice.engine, choice.model ?? '', choice.effort ?? '', choice.fast ? 'fast' : ''].join('\n') : '';

interface ModelChoiceArgs {
    /** The chat the composer is on, live from the store. Absent on the new-chat page. */
    chat: Chat | undefined;
    /** The chat a first message made when sending it failed: a snapshot, so what is picked afterwards is kept here. */
    made: Chat | undefined;
    /** The orchestrator of `chat`. */
    run: Run | undefined;
    /** The new-chat page's preferred provider; the page starts on it while it can be used. */
    preferredEngine?: string;
    balanceProviders?: boolean;
    initialModel?: ModelChoice;
    onModelPick?: (choice: ModelChoice) => void;
}

export interface ModelChoiceState {
    /** What the picker holds and the first message creates the chat with. Nothing for a chat that has no choice of its own. */
    choice: ModelChoice | undefined;
    /** The providers the picker lists, including the chat's current one even if it is unavailable. */
    providers: PickerProvider[];
    /** The new-chat page has no provider to start the chat on. */
    noProvider: boolean;
    /** The person picked a model, or another level of it. */
    pick: (next: ModelChoice) => void;
    /** The provider and model staged for the next message. */
    handoff: ModelChoice | undefined;
    /** Show the accepted choice while the chat update is on its way. */
    acceptHandoff: (next: ModelChoice) => void;
}

/**
 * The model choice behind the composer's picker. A new chat uses the draft's choice, preferred provider, or the automatic default
 * while usage and models arrive until the person picks. In a chat it is the chat's
 * own (`engine`, `model`, `effort`, from the store as they change), and a pick sends `chat.setModel` unless the started chat
 * needs a new provider session. In that case the next message carries the choice.
 */
export function useModelChoice({
    chat,
    made,
    run,
    preferredEngine,
    balanceProviders,
    initialModel,
    onModelPick,
}: ModelChoiceArgs): ModelChoiceState {
    const root = useRootStore();
    const transport = usePlaceTransport();
    const { agents, status } = useAgents();
    const [remembered] = useState(readRemembered);
    const [picked, setPicked] = useState<ModelChoice>();
    const [, reviseDraft] = useState(0);
    // What a chat was picked onto, until the store brings the chat's own record: `from` is what the store held when it settled.
    const [pending, setPending] = useState<{
        chatId: string;
        seq: number;
        from: string;
        choice: ModelChoice;
        settled: boolean;
    }>();
    const pendingSeq = useRef(0);
    const target = chat ?? made;
    const started = target?.orchestratorRunId !== undefined;
    const fixedProvider = started && target?.workflowRunId !== undefined;
    const usable = providerAgents(agents).filter(isUsableProvider);
    // Settings may turn off the provider picked on this new-chat page. Keep a pick through loading or a failed read, but
    // once a successful read confirms it is unavailable, start from a usable provider instead of sending to the old one.
    if (!target && picked && status === 'ready' && !usable.some(agent => agent.id === picked.engine))
        setPicked(undefined);
    // A chat holds its own choice; the new-chat page holds the pick, else the one it starts from.
    const stored = chat ? (choiceOf(chat) ?? choiceOf(run)) : undefined;
    const storedKey = choiceKey(stored);
    const storedRef = useRef({ chatId: chat?.id, key: storedKey });
    useLayoutEffect(() => {
        storedRef.current = { chatId: chat?.id, key: storedKey };
    });
    const heldPick = chat && pending?.chatId === chat.id ? pending : undefined;

    // Once the settled record has moved (or already matches) the pick is let go for good: returning to what it was before must not bring the pick back.
    if (heldPick && heldPick.settled && (heldPick.from !== storedKey || choiceKey(heldPick.choice) === storedKey)) {
        setPending(undefined);
    }

    const waiting =
        heldPick && (!heldPick.settled || (heldPick.from === storedKey && choiceKey(heldPick.choice) !== storedKey))
            ? heldPick.choice
            : undefined;
    const current = waiting ?? stored ?? choiceOf(made);
    const chatId = chat?.id;
    const currentEngine = current?.engine;
    const staged = chatId && started ? existingState(chatId).sessionHandoff : undefined;
    const handoff = !fixedProvider && staged?.from === currentEngine ? staged?.choice : undefined;
    useEffect(() => {
        if (chatId && staged && currentEngine && !handoff && existingState(chatId).sessionHandoff === staged) {
            updateExisting(chatId, { sessionHandoff: undefined });
        }
    }, [chatId, staged, currentEngine, handoff]);

    const fixed = chat ? (handoff ?? current) : (picked ?? current);
    const starting = !chat && !fixed;
    const draftEngine =
        initialModel && usable.some(agent => agent.id === initialModel.engine) ? initialModel.engine : undefined;
    const preferred = draftEngine ?? preferredEngine;
    const shouldBalance = starting && balanceProviders && !preferred;
    const modelsStore = root.modelsFor({ transport });
    const automaticProviders = shouldBalance ? usable.filter(agent => agent.signIn?.status !== 'signed-out') : [];
    const scopedProviderKey = automaticProviders
        .filter(agent => hasModelQuota(agent))
        .map(agent => agent.id)
        .join('\n');
    useEffect(() => {
        if (scopedProviderKey) {
            for (const id of scopedProviderKey.split('\n')) void modelsStore.of(id).load();
        }
    }, [modelsStore, scopedProviderKey]);

    const balanced = balancedEngine(automaticProviders, remembered, id => {
        const list = modelsStore.of(id).models;
        return list?.state === 'ok' ? list.models : [];
    });
    const engine = starting
        ? (balanced ??
          startingEngine(
              (automaticProviders.length ? automaticProviders : usable).map(agent => agent.id),
              remembered,
              preferred
          ))
        : fixed?.engine;
    const list = useAgentModels(engine);
    const models = list?.models?.state === 'ok' ? list.models.models : [];
    const sourceModel =
        starting && initialModel && engine === initialModel.engine && initialModel.model
            ? modelRow(models, initialModel.model)
            : undefined;
    const sourceEffort = sourceModel ? legalEffort(sourceModel, initialModel?.effort) : undefined;
    const unlistedSource =
        starting && initialModel && engine === initialModel.engine && models.length === 0 ? initialModel : undefined;
    const choice = starting
        ? engine
            ? sourceModel
                ? {
                      engine,
                      model: sourceModel.id,
                      ...(sourceEffort && { effort: sourceEffort }),
                      ...(sourceModel.supportsFast && initialModel?.fast && { fast: true }),
                  }
                : (unlistedSource ?? startingChoice(engine, models, remembered))
            : undefined
        : fixed;
    const offered = fixedProvider ? [] : usable.map(agent => agent.id);
    if (started && current && !offered.includes(current.engine)) offered.push(current.engine);
    if (handoff && !offered.includes(handoff.engine)) offered.push(handoff.engine);
    const offeredKey = offered.join('\n');
    // The same array until the agents change, so the picker's effects do not run on every render.
    const providers = useMemo<PickerProvider[]>(
        () =>
            (offeredKey === '' ? [] : offeredKey.split('\n')).map(id => ({
                id,
                name: agents.find(agent => agent.id === id)?.name ?? id,
                list: modelsStore.of(id),
            })),
        [offeredKey, agents, modelsStore]
    );

    const keep = (next: ModelChoice) => writeRemembered(remember(readRemembered(), next));
    const acceptHandoff = (next: ModelChoice) => {
        if (!chat) return;
        const seq = ++pendingSeq.current;
        setPending({ chatId: chat.id, seq, from: storedKey, choice: next, settled: true });
        keep(next);
    };

    const pick = (next: ModelChoice) => {
        if (!target) {
            setPicked(next);
            onModelPick?.(next);
            keep(next);

            return;
        }

        if (fixedProvider && next.engine !== currentEngine) return;

        if (chat && started && current) {
            if (next.engine !== current.engine) {
                updateExisting(chat.id, { sessionHandoff: { from: current.engine, choice: next } });
                reviseDraft(previous => previous + 1);
                return;
            }
            if (handoff) {
                updateExisting(chat.id, { sessionHandoff: undefined });
                reviseDraft(previous => previous + 1);
                if (choiceKey(next) === choiceKey(current)) return;
            }
        }

        const before = handoff ? current : choice;
        const seq = ++pendingSeq.current;
        // Reflect the pick right away so sliders and pills animate in one motion instead of snapping back during the daemon round-trip.
        if (chat) setPending({ chatId: chat.id, seq, from: storedKey, choice: next, settled: false });

        void (async () => {
            const result = await perform(root, {
                type: 'chat.setModel',
                chatId: target.id,
                ...(next.engine !== before?.engine && { engine: next.engine }),
                ...(next.model ? { model: next.model } : next.engine === before?.engine ? { model: null } : {}),
                // A model with no levels leaves none to carry over.
                effort: next.effort ?? null,
                ...(next.fast !== before?.fast && { fast: next.fast === true }),
            });

            if (!result.ok) {
                if (chat) setPending(currentPending => (currentPending?.seq === seq ? undefined : currentPending));
                return;
            }

            if (chat) {
                const pickedChatId = chat.id;
                const savedChat = (result.data as { chat?: Chat } | undefined)?.chat;
                const confirmed = savedChat ? (choiceOf(savedChat) ?? next) : next;
                setPending(currentPending => {
                    if (currentPending?.seq !== seq) return currentPending;
                    const sameChat = storedRef.current.chatId === pickedChatId;
                    const liveStoredKey = sameChat ? storedRef.current.key : currentPending.from;
                    if (sameChat && choiceKey(confirmed) === liveStoredKey) return undefined;
                    return { ...currentPending, choice: confirmed, from: liveStoredKey, settled: true };
                });
            } else {
                setPicked(next);
            }

            keep(next);
        })();
    };

    return {
        choice,
        providers,
        noProvider: !chat && !made && usable.length === 0 && status !== 'loading',
        pick,
        handoff,
        acceptHandoff,
    };
}
