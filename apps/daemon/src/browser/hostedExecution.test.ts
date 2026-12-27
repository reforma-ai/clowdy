import { afterAll, expect, test } from 'bun:test';
import { BROWSER_CONTRACT_VERSION } from '@clowdy/protocol';

import { cleanTempDirs, startHarness } from '../../test/helpers';
import { registerAuthenticatedWorkerAuthority } from '../actor';
import { RemoteBrowserControllerRegistry } from '../backend/worker/remoteBrowserControl';
import { getProject } from '../db/projects';
import { HostedExecutions } from './hostedExecution';
import { createHostedAdmissionRuntime } from './hostedRuntime';

import type { ActorContext, AuthenticatedWorkerAuthority, CloudExecutionGrant } from '../actor';
import type { BrowserBroker } from './broker';
import type { HostedRuntimeOptions } from './hostedRuntime';

afterAll(cleanTempDirs);

// Capability-boundary unit fixture; real authenticated source capture has separate relay tests.
async function capture(
    mode: 'no-client' | 'no-acquisition' | 'modern' | 'denied' | 'direct' | 'lost-before-capture',
    routedControllers?: RemoteBrowserControllerRegistry
) {
    const h = await startHarness();
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const run = h.daemon.services.runs.createRun({
        project: getProject(h.store.db, project.id)!,
        role: 'orchestrator',
        chatId: chat.id,
        summary: 'Negotiated capture',
    });
    const registry = new HostedExecutions(h.store, undefined, { captureCloudGrant: true, routedControllers });
    const owner = { runId: run.id, chatId: chat.id };
    const actor: ActorContext = {
        owner: true,
        userId: 'owner',
        backendId: 'backend',
        workerScope: {
            backendId: 'backend',
            machineId: 'machine',
            enrollmentId: 'enrollment',
            spaceIds: new Set(['space']),
        },
    };
    const revoked = new AbortController();
    let acquired = 0;
    const proof: AuthenticatedWorkerAuthority = {
        backendId: 'backend',
        userId: 'owner',
        machineId: 'machine',
        enrollmentId: 'enrollment',
        clientId: mode === 'no-client' ? undefined : 'opaque-client',
        assertCurrent() {
            if (mode === 'lost-before-capture') throw new Error('Enrollment lost');
        },
        subscribe: () => () => {},
        acquireExecutionGrant:
            mode === 'no-acquisition'
                ? undefined
                : async () => {
                      acquired++;
                      if (mode === 'denied') throw new Error('Denied');
                      return {
                          signal: revoked.signal,
                          assertCurrent: () => revoked.signal.throwIfAborted(),
                          verify: async () => revoked.signal.throwIfAborted(),
                          subscribe: listener => {
                              revoked.signal.addEventListener('abort', listener);
                              return () => revoked.signal.removeEventListener('abort', listener);
                          },
                          release() {},
                      } as CloudExecutionGrant;
                  },
    };
    if (mode !== 'direct') registerAuthenticatedWorkerAuthority(actor, proof);
    registry.stage(run.id, actor);
    registry.begin(run.id);
    return {
        registry,
        owner,
        revoked,
        acquired: () => acquired,
        close: async () => {
            registry.stop();
            routedControllers?.closeAll();
            await h.stop();
        },
    };
}

test.each(['no-client', 'no-acquisition', 'direct'] as const)('keeps %s proof on its prior provider', async mode => {
    const f = await capture(mode);
    try {
        expect(f.registry.hostedRequired(f.owner)).toBe(false);
        expect(f.acquired()).toBe(0);
    } finally {
        await f.close();
    }
});

function registerController(registry: RemoteBrowserControllerRegistry, controllerId: string, clientId: string) {
    const abort = new AbortController();
    registry.bind({
        scope: {
            backendId: 'backend',
            userId: 'owner',
            machineId: 'machine',
            enrollmentId: 'enrollment',
            clientId,
            controllerId,
        },
        hello: { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: ['open'] },
        signal: abort.signal,
        send() {},
        close: () => abort.abort(),
    });
}

test('selects the controller of the originating client when the turn starts', async () => {
    const controllers = new RemoteBrowserControllerRegistry();
    registerController(controllers, 'original', 'opaque-client');
    registerController(controllers, 'other-desktop', 'other-client');
    const f = await capture('modern', controllers);
    try {
        const runtime = createHostedAdmissionRuntime({
            executions: f.registry,
            hosted: {} as HostedRuntimeOptions['hosted'],
            broker: {} as BrowserBroker,
            activateRoutedController: async execution => {
                expect(execution.routedController?.scope.controllerId).toBe('original');
            },
        });
        await expect(
            runtime.select(f.owner, { kind: 'create', url: 'https://example.com/' }, new AbortController().signal)
        ).resolves.toMatchObject({ kind: 'routed' });
    } finally {
        await f.close();
    }
});

test('a replacement controller cannot adopt a captured turn before its first browser command', async () => {
    const controllers = new RemoteBrowserControllerRegistry();
    registerController(controllers, 'original', 'opaque-client');
    const f = await capture('modern', controllers);
    try {
        registerController(controllers, 'replacement', 'opaque-client');
        const runtime = createHostedAdmissionRuntime({
            executions: f.registry,
            hosted: {} as HostedRuntimeOptions['hosted'],
            broker: {} as BrowserBroker,
        });
        expect(f.registry.read(f.owner)).toBeUndefined();
        await expect(
            runtime.select(f.owner, { kind: 'create', url: 'https://example.com/' }, new AbortController().signal)
        ).rejects.toThrow('unavailable');
    } finally {
        await f.close();
    }
});

test('a controller connected after launch cannot change the captured provider', async () => {
    const controllers = new RemoteBrowserControllerRegistry();
    const f = await capture('modern', controllers);
    try {
        registerController(controllers, 'late', 'opaque-client');
        expect(f.registry.read(f.owner)?.routedController).toBeUndefined();
    } finally {
        await f.close();
    }
});

test('pins negotiated capture and preserves the pin when its grant is lost', async () => {
    const f = await capture('modern');
    try {
        expect(f.acquired()).toBe(1);
        expect(f.registry.hostedRequired(f.owner)).toBe(true);
        const binding = f.registry.read(f.owner)!;
        await f.registry.verify(binding, new AbortController().signal);
        f.revoked.abort();
        expect(f.registry.read(f.owner)).toBeUndefined();
        expect(f.registry.hostedRequired(f.owner)).toBe(true);
    } finally {
        await f.close();
    }
});

test('keeps denied negotiated capture required before any browser tool reads it', async () => {
    const f = await capture('denied');
    try {
        await Promise.resolve();
        await Promise.resolve();
        expect(f.acquired()).toBe(1);
        expect(f.registry.read(f.owner)).toBeUndefined();
        expect(f.registry.hostedRequired(f.owner)).toBe(true);
    } finally {
        await f.close();
    }
});

test('pins a negotiated source lost before capture without acquiring a grant', async () => {
    const f = await capture('lost-before-capture');
    try {
        expect(f.registry.read(f.owner)).toBeUndefined();
        expect(f.registry.hostedRequired(f.owner)).toBe(true);
        expect(f.acquired()).toBe(0);
        const runtime = createHostedAdmissionRuntime({
            executions: f.registry,
            hosted: {} as HostedRuntimeOptions['hosted'],
            broker: {} as BrowserBroker,
        });
        await expect(
            runtime.select(f.owner, { kind: 'create', url: 'https://example.test/' }, new AbortController().signal)
        ).rejects.toThrow('unavailable');
    } finally {
        await f.close();
    }
});
