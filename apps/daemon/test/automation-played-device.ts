import { AUTOMATION_ACCESS_REVISION } from '@clowdy/protocol';

import type { AutomationRunnerTimes } from '../src/backend/automations/runner';
import type { BackendDaemonTunnel } from '../src/backend/workspace/tunnel';
import type { AutomationStoreFixture } from './automation-store-fixture';

export type Play = (rest: string, body: any, signal: AbortSignal) => unknown;

const check = { answer: 'yes', reason: 'ready', fixedBy: 'nobody' };
export const ready = { agents: check, project: check, git: check, agentList: [], pullRequestAccounts: [] };
export const reportOf = (runId: string, more: Record<string, unknown> = {}) => ({
    runId,
    seq: 1,
    state: 'running',
    projectId: 'prj_1',
    steps: [{ stepId: 'work', kind: 'script', state: 'running', attempts: 1 }],
    pullRequests: [],
    workMs: 0,
    ...more,
});

/** Puts a device on the tunnel that answers whatever the test says, and nothing else of it is real. */
export async function playDevice(c: AutomationStoreFixture, play: Play, times: Partial<AutomationRunnerTimes> = {}) {
    await c.store.db.write(tx => tx.execute('UPDATE machines SET "controllerRequired"=1 WHERE id=$1', [c.laptop.id]));
    const runner = c.server.automationRunner as unknown as {
        times: AutomationRunnerTimes;
        services: { tunnel: BackendDaemonTunnel };
    };
    Object.assign(runner.times, {
        notReadyMs: 100,
        noAnswerMs: 40,
        accessMs: 200,
        progressWaitMs: 1000,
        progressGapMs: 10,
        ...times,
    });
    const asked: { rest: string; body: any }[] = [];
    const device = { isOnline: true };
    Object.assign(runner.services.tunnel, {
        deviceRevision: (id: string) =>
            device.isOnline && id === c.laptop.id ? AUTOMATION_ACCESS_REVISION : undefined,
        ensureSpace: async () => ({ projectId: 'prj_1', folders: [] }),
        request: async (_connection: unknown, _machine: string, request: Request, rest: string) => {
            const body = await request.json();
            asked.push({ rest, body });
            const answer = await play(rest, body, request.signal);
            return answer instanceof Response ? answer : Response.json(answer);
        },
    });
    return {
        asked: (what: string) => asked.filter(({ rest }) => rest.endsWith(what)),
        device,
        wake: () => c.server.automationRunner.wake(),
    };
}
