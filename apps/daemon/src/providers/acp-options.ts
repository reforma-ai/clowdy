import { RpcError, RpcTimeout, withAppServer } from './appserver';
import { text } from './parse';

import type { AgentModel, MessageDescriptor } from '@clowdy/protocol';
import type { ProbeContext } from './types';

/** One choice of a select option. */
export interface OptionChoice {
    value: string;
    name: string;
}

/** A select option as an agent reports it in `session/new`, read into one shape. */
export interface AcpOption {
    id: string;
    category?: string;
    currentValue?: string;
    choices: OptionChoice[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The choices of a select option, groups flattened and repeats dropped. Whatever is not a record with a text `value` is left out. */
function choicesOf(option: Record<string, unknown>): OptionChoice[] {
    const rows = (Array.isArray(option.options) ? option.options : []).flatMap((choice: unknown) =>
        isRecord(choice) && Array.isArray(choice.options) ? (choice.options as unknown[]) : [choice]
    );
    const seen = new Set<string>();
    const choices: OptionChoice[] = [];

    for (const row of rows) {
        const value = isRecord(row) ? text(row.value) : undefined;

        if (value && !seen.has(value)) {
            seen.add(value);
            choices.push({ value, name: text((row as Record<string, unknown>).name) ?? value });
        }
    }

    return choices;
}

/** The select options of a `session/new` answer. */
export function parseOptions(answer: unknown): AcpOption[] {
    const rows = isRecord(answer) && Array.isArray(answer.configOptions) ? (answer.configOptions as unknown[]) : [];

    return rows.flatMap(row => {
        const id = isRecord(row) && row.type === 'select' ? text(row.id) : undefined;

        if (!isRecord(row) || !id) {
            return [];
        }

        const category = text(row.category);
        const currentValue = text(row.currentValue);

        return [{ id, ...(category && { category }), ...(currentValue && { currentValue }), choices: choicesOf(row) }];
    });
}

export const optionOf = (options: AcpOption[], category: string): AcpOption | undefined =>
    options.find(option => option.category === category);

/** What opening a session with no prompt showed: its id, and its options. */
export interface OpenedSession {
    sessionId: string;
    options: AcpOption[];
    capabilities?: { images?: boolean; loadSession?: boolean };
    legacyModels?: AgentModel[];
}

/**
 * Opens a session with no prompt and so no model call (`initialize`, then `session/new` in a neutral folder), for the agents whose own list or sign-in state is only there, and ends it
 * with the program. Rejects with what failed (`RpcError`, `RpcTimeout`, or the program ending). The id is for an agent that keeps what a session leaves (Antigravity), so a read can clear its own.
 */
export async function openedSession(context: ProbeContext, args: string[], timeoutMs = 30_000): Promise<OpenedSession> {
    return await withAppServer(
        context,
        async rpc => {
            const initialized = await rpc.call('initialize', {
                protocolVersion: 1,
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                clientInfo: { name: 'clowdy', title: 'Clowdy', version: '0' },
            });

            const answer = await rpc.call('session/new', { cwd: context.cwd, mcpServers: [] });

            const capabilities =
                isRecord(initialized) && isRecord(initialized.agentCapabilities)
                    ? initialized.agentCapabilities
                    : undefined;
            const prompt =
                capabilities && isRecord(capabilities.promptCapabilities) ? capabilities.promptCapabilities : undefined;
            const legacy = isRecord(answer) && isRecord(answer.models) ? answer.models : undefined;
            const legacyModels = Array.isArray(legacy?.availableModels)
                ? legacy.availableModels.flatMap((item: unknown) => {
                      if (!isRecord(item)) return [];
                      const id = text(item.modelId);
                      return id
                          ? [
                                {
                                    id,
                                    name: text(item.name) ?? id,
                                    ...(legacy?.currentModelId === id && { isDefault: true }),
                                },
                            ]
                          : [];
                  })
                : undefined;
            return {
                sessionId: isRecord(answer) ? (text(answer.sessionId) ?? '') : '',
                options: parseOptions(answer),
                ...(legacyModels?.length && { legacyModels }),
                ...(capabilities && {
                    capabilities: {
                        ...(typeof prompt?.image === 'boolean' && { images: prompt.image }),
                        ...(typeof capabilities.loadSession === 'boolean' && { loadSession: capabilities.loadSession }),
                    },
                }),
            };
        },
        timeoutMs,
        args
    );
}

/** The options of `openedSession`, for the agents whose reads leave nothing behind. */
export async function openedOptions(context: ProbeContext, args: string[], timeoutMs = 30_000): Promise<AcpOption[]> {
    return (await openedSession(context, args, timeoutMs)).options;
}

/**
 * The models of the option of category `model`, each with the levels of the option of category `thought_level` (an agent that has one reports it for the model the
 * session opened on, and a level the model does not take is refused when it is set). `default` is the agent's word for "send no level", not a level. The model the
 * session opened on is the default. Absent when the agent reports no model option.
 */
export function modelsOf(options: AcpOption[]): AgentModel[] | undefined {
    const model = optionOf(options, 'model');

    if (!model || model.choices.length === 0) {
        return undefined;
    }

    const levels = optionOf(options, 'thought_level');
    const efforts = levels?.choices.map(choice => choice.value).filter(value => value !== 'default') ?? [];
    const fallback = levels?.currentValue && efforts.includes(levels.currentValue) ? levels.currentValue : undefined;

    return model.choices.map(({ value, name }) => ({
        id: value,
        name,
        ...(value === model.currentValue && { isDefault: true }),
        ...(efforts.length > 0 && { efforts, ...(fallback && { defaultEffort: fallback }) }),
    }));
}

/** What went wrong with a read that failed, in a person's words. */
export function failedRead(error: unknown, name: string): string {
    if (error instanceof RpcTimeout) {
        return `${name} did not answer in time`;
    }

    if (error instanceof RpcError) {
        return `${name} refused to open a session: ${error.message}`.slice(0, 200);
    }

    return `Could not start ${name}`;
}

/** Provider-owned RPC text stays in the English fallback, never in catalog interpolation values. */
export function failedReadMessage(error: unknown, name: string): MessageDescriptor | undefined {
    if (error instanceof RpcError) return undefined;
    return { key: error instanceof RpcTimeout ? 'daemon_provider_timeout' : 'daemon_provider_start', values: { name } };
}
