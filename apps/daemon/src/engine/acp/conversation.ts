import { errorMessage } from '../../errors';
import { clowdyTagged } from '../tags';
import { ProcessEnded } from './connection';
import { classifyFailure, failureEvent } from './failure';
import { wait } from './layer';

import type { EngineEvent, SessionTitle } from '../types';

/*
 * What the protocol layers do the same way, whatever the version of ACP: choosing the model and the reasoning level among an agent's options,
 * naming the session, putting the system prompt and the record in front of the message, and what a prompt that ended without an answer means.
 */

/** A select option or boolean speed toggle, read into one shape from either protocol. */
export interface SelectOption {
    id: string;
    category?: string | null;
    currentValue: string;
    boolean?: true;
    choices: { value: string; name: string }[];
}

/** What to send to set an option: its id and the value, or nothing when the option is already on it. */
export interface ConfigChange {
    configId: string;
    value: string;
    boolean?: true;
    /** The option is on this value already, so there is nothing to send. */
    unchanged: boolean;
}

/** ACP v2 exposes speed as a boolean even when the same adapter offers a select in v1. */
export function booleanSpeedOption(id: string, category: string | null | undefined, current: boolean): SelectOption[] {
    return id === 'fast' || id === 'fast-mode'
        ? [
              {
                  id,
                  category,
                  boolean: true,
                  currentValue: String(current),
                  choices: [
                      { value: 'false', name: 'Off' },
                      { value: 'true', name: 'On' },
                  ],
              },
          ]
        : [];
}

/** The select options of one category: `model` picks the model, `thought_level` the reasoning level, `mode` the permission mode. */
const selectsOf = (options: SelectOption[], category: string): SelectOption[] =>
    options.filter(option => option.category === category);

/**
 * The options that carry the permission mode: `mode` for most agents, and `permissions` for one whose own `mode` is something else (Copilot's `mode` is Agent, Plan
 * or Autopilot, and its `allow_all` is the permission policy).
 */
const modeSelects = (options: SelectOption[]): SelectOption[] => [
    ...selectsOf(options, 'mode'),
    ...selectsOf(options, 'permissions'),
];

/** The choice of `option` called `wanted`, by value or by name, case-insensitive. */
function changeTo(option: SelectOption, wanted: string): ConfigChange | undefined {
    const lower = wanted.toLowerCase();
    const match =
        option.choices.find(choice => choice.value.toLowerCase() === lower) ??
        option.choices.find(choice => choice.name.toLowerCase() === lower);

    return (
        match && {
            configId: option.id,
            value: match.value,
            ...(option.boolean && { boolean: true }),
            unchanged: option.currentValue === match.value,
        }
    );
}

/** The id of the option that picks the model, and the value of `model` among its choices (by value or by name). */
function modelChoice(options: SelectOption[], model: string): ConfigChange | undefined {
    const [option] = selectsOf(options, 'model');

    return option && changeTo(option, model);
}

/** The id of the option that sets the permission mode, and the value of `mode` among its choices. */
function modeChoice(options: SelectOption[], mode: string): ConfigChange | undefined {
    for (const option of modeSelects(options)) {
        const change = changeTo(option, mode);

        if (change) {
            return change;
        }
    }

    return undefined;
}

/**
 * The reasoning option that has a choice called `effort`. An agent names it as it likes (Claude `effort`, Codex `reasoning_effort`, one of
 * Cursor's several per model), and a model may carry other `thought_level` options with other values (Cursor's `thinking`), so the option is
 * found by the value it offers. Call it on the options the agent reported after the model was set: a model decides which levels exist.
 */
function effortChoice(options: SelectOption[], effort: string): ConfigChange | undefined {
    for (const option of selectsOf(options, 'thought_level')) {
        const change = changeTo(option, effort);

        if (change) {
            return change;
        }
    }

    return undefined;
}

function configuredModelOf(options: SelectOption[]): string | undefined {
    const models = selectsOf(options, 'model').filter(option => !option.boolean);
    const [model] = models;
    return models.length === 1 && model?.choices.some(choice => choice.value === model.currentValue)
        ? model.currentValue
        : undefined;
}

export interface Choices {
    agent: string;
    /** The options the agent opened the session with. */
    options: SelectOption[];
    model?: string;
    strictModel?: boolean;
    effort?: string;
    fast?: boolean;
    /** The agent's own id of the permission mode the person's preset asks for (`ResolvedAgent.permission.mode`); absent when the preset sets none. */
    mode?: string;
    strictMode?: boolean;
    /** Sends one change; gives back the options as they are now, or nothing when the answer lists none. */
    set(change: ConfigChange): Promise<SelectOption[] | undefined>;
    /** Fallback when the session advertises legacy models instead of a model config option. */
    setLegacyModel?(model: string): Promise<boolean>;
    /** Fallback for a session that advertised legacy modes instead of a config option. */
    setLegacyMode?(mode: string): Promise<boolean>;
}

/**
 * Puts the session on the model, the reasoning level and the permission mode the run asked for, where the agent offers them. The model goes first: it
 * decides which levels (and, for Claude, which modes) the agent offers, and the answer to a change lists the options as they are now. A choice the
 * agent does not offer is logged and left to it unless strict model selection was requested.
 */
export async function applyChoices({
    agent,
    options,
    model,
    strictModel,
    effort,
    fast,
    mode,
    strictMode,
    set: sendChange,
    setLegacyModel,
    setLegacyMode,
}: Choices): Promise<string | undefined> {
    let current = options;
    let confirmedModel = configuredModelOf(current);
    const set = async (change: ConfigChange) => {
        const updated = await sendChange(change);
        if (updated) confirmedModel = configuredModelOf(updated);
        else if (current.some(option => option.id === change.configId && option.category === 'model')) {
            confirmedModel = undefined;
        }
        return updated;
    };

    if (model) {
        const choice = modelChoice(current, model);

        if (!choice && (selectsOf(current, 'model').length > 0 || !(await setLegacyModel?.(model)))) {
            if (strictModel || fast) throw new Error(`${agent} does not offer the selected model "${model}"`);
            console.warn(`[clowdy] ${agent} offers no model called "${model}"; it keeps its own choice`);
        } else if (choice && !choice.unchanged) {
            const updated = await set(choice);
            const returnedModel = updated?.find(option => option.id === choice.configId);
            if ((strictModel || fast) && returnedModel && returnedModel.currentValue !== choice.value) {
                throw new Error(`${agent} did not select the requested model "${model}"`);
            }
            current = updated ?? current;
        }
    }

    if (effort) {
        const choice = effortChoice(current, effort);

        if (!choice) {
            console.warn(
                `[clowdy] ${agent} offers no reasoning level called "${effort}"${model ? ` for ${model}` : ''}; it keeps its own choice`
            );
        } else if (!choice.unchanged) {
            current = (await set(choice)) ?? current;
        }
    }

    // ACP adapters expose fast mode as a speed select (on/off); Cursor uses true/false.
    // Apply after the model and effort since these may change its advertised options.
    const speed = current.find(option => option.id === 'fast' || option.id === 'fast-mode');
    const tier = speed && (changeTo(speed, fast ? 'on' : 'off') ?? changeTo(speed, fast ? 'true' : 'false'));
    if (fast && !tier) throw new Error(`${agent} does not offer fast mode for the selected model`);
    if (tier && !tier.unchanged) {
        const updated = await set(tier);
        const reported = updated?.find(option => option.id === tier.configId);
        if (reported && reported.currentValue !== tier.value)
            throw new Error(`${agent} did not apply the requested speed`);
        current = updated ?? current;
    }

    if (mode) {
        const choice = modeChoice(current, mode);

        if (!choice && (modeSelects(current).length > 0 || !(await setLegacyMode?.(mode)))) {
            if (strictMode) throw new Error(`${agent} does not offer the required permission mode "${mode}"`);
            console.warn(`[clowdy] ${agent} offers no permission mode called "${mode}"; it keeps its own choice`);
        } else if (choice && !choice.unchanged) {
            const updated = await set(choice);
            const returnedMode = updated?.find(option => option.id === choice.configId);
            if (strictMode && returnedMode && returnedMode.currentValue !== choice.value) {
                throw new Error(`${agent} did not select the required permission mode "${mode}"`);
            }
        }
    }
    return confirmedModel;
}

/**
 * Gives the agent the title the runtime keeps, before the first message: the agent keeps a title the client gave and makes none of its own (ACP says
 * so, and both adapters do). Only for a session the agent names itself (`naming`), which is a new one. `send` makes the request.
 */
export async function keepTitle(
    { agent, signal, title, naming }: { agent: string; signal: AbortSignal; title?: SessionTitle; naming: boolean },
    send: (title: string) => Promise<unknown>
): Promise<void> {
    if (!title || !('keep' in title) || !naming) {
        return;
    }

    try {
        await send(title.keep);
    } catch (error) {
        if (signal.aborted || error instanceof ProcessEnded) {
            throw error;
        }

        // Not fatal: the agent names the session as it would have, and the runtime ignores the name.
        console.warn(`[clowdy] ${agent} would not take a title for its session: ${errorMessage(error)}`);
    }
}

/**
 * What goes in front of the first message of a conversation the agent has not seen: the system prompt, when the agent cannot take one in the session
 * request (including the first prompt of a forked thread), and the record of the conversation when this session replaces one that could not be continued. Each part is Clowdy's own text and is in a tag
 * of its own (`<clowdy-system-instruction>`, `<clowdy-conversation-record>`), so the agent, and a title it writes, can tell it from what the person said.
 */
export function prefaceOf({
    systemPrompt,
    supportsSystemPrompt,
    resumed,
    refreshSystemPrompt,
    record,
}: {
    systemPrompt?: string;
    supportsSystemPrompt: boolean;
    resumed: boolean;
    refreshSystemPrompt?: boolean;
    record?: string;
}): string {
    return [
        !supportsSystemPrompt &&
            (!resumed || refreshSystemPrompt) &&
            systemPrompt &&
            clowdyTagged('system-instruction', `\n${systemPrompt}\n`),
        record && clowdyTagged('conversation-record', `\n${record}\n`),
    ]
        .filter(Boolean)
        .map(part => `${part}\n\n`)
        .join('');
}

/**
 * Codex warns, as an assistant message right after it resumes a session, that the session was recorded with another model than the one
 * it resumes with. Clowdy resumes on the person's own settings and changes the model to the chat's before the prompt, so the warning is noise.
 */
const RESUME_WARNING = /^Warning: This session was recorded with model /;

export const isResumeWarning = (text: string): boolean => RESUME_WARNING.test(text);

/** A prompt can end for a reason that is not a finished answer. */
export function stopFailure(reason: string | null | undefined, agent: string): EngineEvent | undefined {
    switch (reason) {
        case 'max_tokens':
            return {
                type: 'error',
                message: `${agent} stopped because it reached the limit on the length of an answer.`,
                code: 'unknown',
            };
        case 'max_turn_requests':
            return {
                type: 'error',
                message: `${agent} stopped because it reached its limit on steps in one turn.`,
                code: 'unknown',
            };
        case 'refusal':
            return failureEvent(
                classifyFailure({ agent, text: 'The agent declined the request', kind: 'invalid_request' })
            );
        default:
            return undefined;
    }
}

/**
 * The extension both pinned adapters (Claude Code's and Codex's) have to hand a message to the turn in flight, over either protocol; the SDK has no types for
 * it. An agent that can do it says `_meta.steering.supported` in its answer to `initialize`. `promptRequired` as the idle behaviour makes an agent with no
 * turn running answer so instead of starting a turn of its own that no request of the client owns. Claude Code's adapter does not say it on v2 (it inserts a
 * plain prompt into the running turn there); Codex's does, and holds a plain prompt until the turn ends, so it is steered with this.
 */
export const STEER_METHOD = '_session/steering';

export interface SteerRequest {
    sessionId: string;
    prompt: ({ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string })[];
    _meta: { steering: { idleBehavior: 'promptRequired' } };
}

export type SteerResponse =
    | { outcome: 'injected' }
    | { outcome: 'startedNewTurn' }
    | { outcome: 'promptRequired'; reason?: string };

/** The steer request for `text`. */
export const steerRequest = (sessionId: string, text: string, prompt?: SteerRequest['prompt']): SteerRequest => ({
    sessionId,
    prompt: prompt ?? [{ type: 'text', text }],
    _meta: { steering: { idleBehavior: 'promptRequired' } },
});

/** Whether the agent's answer to `initialize` says it can take a steer through the extension. */
export function advertisesSteering(init: { _meta?: Record<string, unknown> | null }): boolean {
    const steering = init._meta?.steering as { supported?: unknown } | undefined;

    return steering?.supported === true;
}

/**
 * An agent may not have begun the turn of a prompt it has just been sent, and answers a steer then with `promptRequired`. While the prompt is still
 * running the steer is asked again this often, this many times.
 */
const STEER_RETRY_MS = 100;
const STEER_ATTEMPTS = 20;

/**
 * Asks the agent to take a steer through the extension (`ask` sends the request), again while it says no turn runs yet and the prompt is still with it.
 * Resolves whether the message went into the running turn (`injected`); any other answer leaves it to the runtime. A failed request throws.
 */
export async function steerByExtension(
    ask: () => Promise<SteerResponse | undefined>,
    { running, aborted }: { running(): boolean; aborted(): boolean }
): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
        const answer = await ask();

        if (answer?.outcome !== 'promptRequired' || attempt >= STEER_ATTEMPTS) {
            return answer?.outcome === 'injected';
        }

        await wait(STEER_RETRY_MS);

        if (!running() || aborted()) {
            return false;
        }
    }
}
