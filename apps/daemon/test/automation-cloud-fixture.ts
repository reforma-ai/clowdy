import { automationDevice, play, repository } from './automation-devices-fixture';
import { waitFor } from './helpers';
import { json } from './shared-device-fixture';

import type {
    AutomationDetail,
    AutomationDocument,
    AutomationRunDetail,
    AutomationRunListItem,
    AutomationsRevision,
} from '@clowdy/protocol';
import type { DeviceRuns } from '../src/backend/automations/deviceRuns';
import type { AutomationRunnerTimes } from '../src/backend/automations/runner';
import type { AutomationDeviceFixture } from './automation-devices-fixture';
import type { Script } from './helpers';

export interface Answer<T> {
    status: number;
    body: T;
}

/** The times of a device's own engine, short. */
export const QUICK_RUNS = { retryDelayMs: 10, reminderSettleMs: 10, stopGraceMs: 50, stoppingPollMs: 20 };

/** A device with a ready agent and the repository, Cloud with a quick loop, and the routes of automations. */
export async function cloudAutomations({
    script,
    times,
    repo = true,
    on,
}: {
    script?: Script;
    times?: Partial<AutomationRunnerTimes>;
    repo?: boolean;
    /** A device that is there already, with its repository. */
    on?: AutomationDeviceFixture;
} = {}) {
    const d = on ?? (await automationDevice(script, 'native', { automations: QUICK_RUNS }));
    play(d, { fake: { signIn: { status: 'signed-in', account: { method: 'subscription' } } } });
    if (repo && !on) await repository(d);
    const runner = d.f.server.automationRunner;
    Object.assign((runner as unknown as { times: AutomationRunnerTimes }).times, {
        notReadyMs: 100,
        noAnswerMs: 50,
        accessMs: 200,
        progressWaitMs: 2000,
        ...times,
    });
    const { store } = d.f;
    const worker = d.worker.membership(d.f.backendId)!;

    const request = async <T>(
        token: string,
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {}
    ): Promise<Answer<T>> => {
        const init = body === undefined ? {} : json(body, method);
        const response = await d.f.call(token, `/v1/spaces/${d.space.id}/${path}`, method, {
            ...init,
            headers: { ...(init.headers as Record<string, string>), ...headers },
        });
        return { status: response.status, body: (await response.json()) as T };
    };
    const admin = d.f.client.token;
    /** An agent in a chat of the device: of its owner, or of the account the header names. */
    const agent = <T>(method: string, path: string, body?: unknown, owner?: string) =>
        request<T>(worker.token, method, path, body, {
            'x-clowdy-chat': 'cht_agent',
            ...(owner && { 'x-clowdy-chat-owner': owner }),
        });

    const document = (more: Partial<AutomationDocument> = {}): AutomationDocument => ({
        name: 'Upkeep',
        triggers: [{ type: 'manual' }],
        where: { device: 'Workspace' },
        flow: [{ script: 'work', run: 'echo done' }],
        ...more,
    });
    const ok = <T>({ status, body }: Answer<T>): T => {
        if (status !== 200) throw new Error(`${status} ${JSON.stringify(body)}`);
        return body;
    };
    const create = async (more: Partial<AutomationDocument> = {}) =>
        ok(await request<AutomationDetail>(admin, 'POST', 'automations', { document: document(more) }));
    const enable = async (id: string, enabled = true) =>
        ok(await request<AutomationDetail>(admin, 'PUT', `automations/${id}/enabled`, { enabled }));
    const start = async (id: string) =>
        ok(await request<AutomationRunListItem>(admin, 'POST', `automations/${id}/runs`, {}));
    const run = async (id: string) => ok(await request<AutomationRunDetail>(admin, 'GET', `automation-runs/${id}`));
    const runs = async (query = '') =>
        ok(await request<{ runs: AutomationRunListItem[] }>(admin, 'GET', `automation-runs${query}`)).runs;
    const revision = async () => ok(await request<AutomationsRevision>(admin, 'GET', 'automations/revision'));
    /** Waits until Cloud's copy of a run is as asked. */
    const until = async (id: string, state: string | ((run: AutomationRunDetail) => boolean), ms = 15_000) => {
        let last: AutomationRunDetail | undefined;
        try {
            return await waitFor<AutomationRunDetail>(
                async () => {
                    last = await run(id);
                    return (typeof state === 'string' ? last.state === state : state(last)) && last;
                },
                `run ${id}`,
                ms
            );
        } catch (error) {
            throw new Error(`The run is ${JSON.stringify(last)}`, { cause: error });
        }
    };

    const device = (runner as unknown as { services: { device: DeviceRuns } }).services.device;
    const open = d.tunnel.open.bind(d.tunnel);
    /** Cuts the device off and keeps it off: every connection it makes is closed again. */
    const leave = () => {
        d.tunnel.open = peer => peer.close(1001);
        const peer = d.wires.peers.get(d.machineId);
        if (peer) {
            d.tunnel.close(peer);
            peer.close(1001);
        }
    };
    const comeBack = async () => {
        d.tunnel.open = open;
        await waitFor(() => device.isOnline(d.machineId), 'the device to come back', 15_000);
    };
    /** What the device itself has of a run. */
    const onDevice = (id: string) => d.h.daemon.services.automations.getRun(id);

    return {
        ...d,
        device,
        /** A command of a person to the chats of automations on the device. */
        command: d.run,
        leave,
        comeBack,
        onDevice,
        runner,
        store,
        workerAccount: worker,
        request,
        agent,
        admin,
        document,
        ok,
        create,
        enable,
        start,
        run,
        runs,
        revision,
        until,
    };
}
export type CloudAutomations = Awaited<ReturnType<typeof cloudAutomations>>;
