import { createHash } from 'node:crypto';

import { failedRead, failedReadMessage } from './acp-options';
import { RpcError, withAppServer } from './appserver';

import type { AgentModel, AgentModels } from '@clowdy/protocol';
import type { ProbeContext } from './types';

/** JSON-RPC code of ACP's "authentication required", what `session/new` answers a Copilot that has no login. */
const AUTH_REQUIRED = -32000;

/** How long a session that advertised nothing to pick is not opened again: the same ten minutes the catalog keeps a list it read. */
const NOTHING_TO_PICK_MS = 10 * 60_000;

const NOTHING_TO_PICK = 'Copilot did not advertise selectable models';

const NO_DEFAULT = 'Copilot did not offer the model it starts on';

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The rows of a select option, the members of its groups included, as the engine reads them when it applies a model (`selectsOf` in `engine/acp/v1.ts`): a row that sits in a
 * group is as pickable as one that does not, so a list that left groups out would show fewer models than the session takes.
 */
function rowsOf(option: Record<string, unknown>): Record<string, unknown>[] {
    const rows: unknown[] = Array.isArray(option.options) ? option.options : [];

    return rows
        .flatMap(row => (record(row) && Array.isArray(row.options) ? (row.options as unknown[]) : [row]))
        .filter(record);
}

/**
 * The models the session's own `model` option offers: the one the engine applies a chat's model with, so the list and the choice are the same ACP. Nothing is added to it. A row that
 * Copilot marks as not enabled (`_meta.copilotEnablement`) is left out, and so is an `auto` row that nothing says is enabled unless it is the session's own choice (Copilot advertised
 * Auto with a provider of the person's own, and refused to select it). The first row of an id wins: Copilot has repeated Auto.
 */
function advertisedModels(answer: unknown): AgentModel[] {
    if (!record(answer) || !Array.isArray(answer.configOptions)) return [];
    const option = answer.configOptions.find(row => record(row) && row.type === 'select' && row.category === 'model');
    if (!record(option)) return [];

    const models = new Map<string, AgentModel>();
    for (const row of rowsOf(option)) {
        if (typeof row.value !== 'string' || !row.value || models.has(row.value)) continue;
        const status = record(row._meta) ? row._meta.copilotEnablement : undefined;
        const current = row.value === option.currentValue;
        if (
            (status !== undefined && status !== 'enabled') ||
            (row.value === 'auto' && !current && status !== 'enabled')
        )
            continue;
        models.set(row.value, {
            id: row.value,
            name: typeof row.name === 'string' && row.name ? row.name : row.value,
            ...(current && { isDefault: true }),
        });
    }

    return [...models.values()];
}

/** Environment that decides which Copilot home and account a session opens in. Only its hash is kept. */
const ACCOUNT_ENV = /^(?:COPILOT_|GH_|GITHUB_|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|XDG_)/;

function accountKey({ program, env }: ProbeContext): string {
    const hash = createHash('sha256').update(program);
    for (const name of Object.keys(env)
        .filter(key => ACCOUNT_ENV.test(key))
        .sort())
        hash.update(`\0${name}=${env[name]}`);

    return hash.digest('hex');
}

/** When a session of this program, home and account last gave no list, and so is not opened again until the time shown, with what the picker is told meanwhile. */
const nothingToPick = new Map<string, { until: number; detail: string; detailMessage: { key: string } }>();

/**
 * Opens an empty session in the same home and environment as a chat and reads its model option. Copilot keeps that session in its home (a folder in `session-state`, a log, rows in its
 * database) and touches `config.json`, which nothing here can undo: `session/close` keeps it, and Copilot has no command that deletes one without a second session. A read that finds a list is
 * kept by the catalog for ten minutes. A read that finds none would be asked again at each opening of the picker, so it is kept here for as long (a failure is not: a program that cannot be
 * started or is not signed in opens no session).
 */
export async function copilotModels(context: ProbeContext): Promise<AgentModels> {
    const key = accountKey(context);

    const held = nothingToPick.get(key);

    if (held && held.until > context.now())
        return { state: 'unavailable', models: [], detail: held.detail, detailMessage: held.detailMessage };

    try {
        const models = await withAppServer(
            { ...context, env: { ...context.env, COPILOT_AUTO_UPDATE: 'false' } },
            async rpc => {
                await rpc.call('initialize', {
                    protocolVersion: 1,
                    clientCapabilities: {
                        fs: { readTextFile: false, writeTextFile: false },
                        terminal: false,
                        _meta: { 'github.com/copilot': { interactive: true } },
                    },
                    clientInfo: { name: 'clowdy', title: 'Clowdy', version: '0' },
                });
                const answer = await rpc.call('session/new', { cwd: context.cwd, mcpServers: [] });
                if (record(answer) && typeof answer.sessionId === 'string') {
                    await rpc.call('session/close', { sessionId: answer.sessionId }).catch(() => undefined);
                }
                return advertisedModels(answer);
            },
            30_000,
            ['--acp', '--no-auto-update']
        );

        // A list that does not say which model the session starts on is withheld: the picker would take its first row for the default, and a new chat would be pinned to a model that the person
        // did not choose and that Copilot does not start on.
        if (models.some(model => model.isDefault)) {
            nothingToPick.delete(key);

            return { state: 'ok', models, fetchedAt: context.now() };
        }

        const detail = models.length > 0 ? NO_DEFAULT : NOTHING_TO_PICK;
        const detailMessage = { key: models.length > 0 ? 'daemon_copilot_no_default' : 'daemon_copilot_no_models' };

        nothingToPick.set(key, { until: context.now() + NOTHING_TO_PICK_MS, detail, detailMessage });

        return { state: 'unavailable', models: [], detail, detailMessage };
    } catch (error) {
        return {
            state: 'error',
            models: [],
            detail:
                error instanceof RpcError && error.code === AUTH_REQUIRED
                    ? 'Copilot is not signed in: run copilot login'
                    : failedRead(error, 'Copilot'),
            detailMessage:
                error instanceof RpcError && error.code === AUTH_REQUIRED
                    ? { key: 'daemon_copilot_signin' }
                    : failedReadMessage(error, 'Copilot'),
        };
    }
}
