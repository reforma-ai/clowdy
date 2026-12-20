import { useMemo, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useAgentModels, useAgents, useRootStore } from '../../stores';
import { isUsableProvider, providerAgents } from '../settings/providers/providerView';
import { perform } from './commands';
import {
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

/** Why the new-chat page cannot send: no agent is switched on and installed. */
export const NO_PROVIDER_HINT = 'Set up a provider in Settings > Providers';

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
    initialModel?: ModelChoice;
    onModelPick?: (choice: ModelChoice) => void;
}

export interface ModelChoiceState {
    /** What the picker holds and the first message creates the chat with. Nothing for a chat that has no choice of its own. */
    choice: ModelChoice | undefined;
    /** The providers the picker lists: those that can be used, or the chat's own once its orchestrator has started. */
    providers: PickerProvider[];
    /** The new-chat page has no provider to start the chat on. */
    noProvider: boolean;
    /** The person picked a model, or another level of it. */
    pick: (next: ModelChoice) => void;
}

/**
 * The model choice behind the composer's picker. On the new-chat page it starts on the preferred provider, else from what the
 * person last picked on this machine (`startingChoice`), looks again as the models arrive until they pick, and holds their pick from then on. In a chat it is the chat's
 * own (`engine`, `model`, `effort`, from the store as they change), and a pick sends `chat.setModel`; before the orchestrator has
 * started the provider may change too. Every pick is remembered for the next new chat.
 */
export function useModelChoice({
    chat,
    made,
    run,
    preferredEngine,
    initialModel,
    onModelPick,
}: ModelChoiceArgs): ModelChoiceState {
    const root = useRootStore();
    const transport = usePlaceTransport();
    const { agents, status } = useAgents();
    const [remembered] = useState(readRemembered);
    const [picked, setPicked] = useState<ModelChoice>();
    // What a chat was picked onto, until the store brings the chat's own record: `from` is what the store held when it was picked.
    const [pending, setPending] = useState<{ chatId: string; from: string; choice: ModelChoice }>();
    const target = chat ?? made;
    // From the first message on, the provider is fixed.
    const started = target?.orchestratorRunId !== undefined;
    const usable = providerAgents(agents).filter(isUsableProvider);
    // Settings may turn off the provider picked on this new-chat page. Keep a pick through loading or a failed read, but
    // once a successful read confirms it is unavailable, start from a usable provider instead of sending to the old one.
    if (!target && picked && status === 'ready' && !usable.some(agent => agent.id === picked.engine))
        setPicked(undefined);
    // A chat holds its own choice; the new-chat page holds the pick, else the one it starts from.
    const stored = chat ? (choiceOf(chat) ?? choiceOf(run)) : undefined;
    const heldPick = chat && pending?.chatId === chat.id ? pending : undefined;

    // Once the record has moved the pick is let go for good: the record changing back to what it was must not bring the pick back.
    if (heldPick && heldPick.from !== choiceKey(stored)) setPending(undefined);

    const waiting = heldPick && heldPick.from === choiceKey(stored) ? heldPick.choice : undefined;
    const fixed = chat ? (waiting ?? stored) : (picked ?? choiceOf(made));
    const starting = !chat && !fixed;
    const engine = starting
        ? startingEngine(
              usable.map(agent => agent.id),
              remembered,
              preferredEngine
          )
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
    const offered = started ? (choice ? [choice.engine] : []) : usable.map(agent => agent.id);
    const offeredKey = offered.join('\n');
    // The same array until the agents change, so the picker's effects do not run on every render.
    const modelsStore = typeof root.modelsFor === 'function' ? root.modelsFor({ transport }) : root.models;
    const providers = useMemo<PickerProvider[]>(
        () =>
            (offeredKey === '' ? [] : offeredKey.split('\n')).map(id => ({
                id,
                name: agents.find(agent => agent.id === id)?.name ?? id,
                list: modelsStore.of(id),
            })),
        [offeredKey, agents, modelsStore]
    );

    const pick = (next: ModelChoice) => {
        const keep = () => writeRemembered(remember(readRemembered(), next));

        if (!target) {
            setPicked(next);
            onModelPick?.(next);
            keep();

            return;
        }

        void (async () => {
            const result = await perform(root, {
                type: 'chat.setModel',
                chatId: target.id,
                // Only a chat that has not started lists another provider, so another provider here is a change the daemon allows.
                ...(next.engine !== choice?.engine && { engine: next.engine }),
                ...(next.model ? { model: next.model } : next.engine === choice?.engine ? { model: null } : {}),
                // A model with no levels leaves none to carry over.
                effort: next.effort ?? null,
                ...(next.fast !== choice?.fast && { fast: next.fast === true }),
            });

            if (!result.ok) return;

            // The daemon took it: the pill says so now, and not when the chat's record gets here (it is stopped holding once that moves).
            if (chat) setPending({ chatId: chat.id, from: choiceKey(stored), choice: next });
            else setPicked(next);

            keep();
        })();
    };

    return { choice, providers, noProvider: !chat && !made && usable.length === 0 && status !== 'loading', pick };
}
