import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkerStore } from './store';

const initial = {
    backendId: 'backend',
    machineId: 'machine',
    url: 'https://fixture.test',
    token: 'private-credential',
    ca: null,
};

test('keeps generation across identical saves and reopening, separate from credentials', () => {
    const directory = mkdtempSync(join(tmpdir(), 'clo1027-enrollment-'));
    let worker = new WorkerStore(directory);
    try {
        worker.saveMembership(initial);
        const generation = worker.membershipGeneration(initial.backendId);
        expect(generation).toBeTruthy();
        expect(generation).not.toContain(initial.token);
        worker.saveMembership(initial);
        expect(worker.membershipGeneration(initial.backendId)).toBe(generation);
        worker.close();
        worker = new WorkerStore(directory);
        expect(worker.membershipGeneration(initial.backendId)).toBe(generation);
    } finally {
        worker.close();
        rmSync(directory, { recursive: true, force: true });
    }
});

test.each([
    { token: 'replacement-credential' },
    { machineId: 'replacement-machine' },
    { url: 'https://replacement.test' },
    { ca: 'replacement-ca' },
])('rotates real enrollment identity without changing createdAt (case %#)', change => {
    const directory = mkdtempSync(join(tmpdir(), 'clo1027-enrollment-'));
    const worker = new WorkerStore(directory);
    try {
        worker.saveMembership(initial);
        const generation = worker.membershipGeneration(initial.backendId);
        const createdAt = worker.membership(initial.backendId)!.createdAt;
        const events: string[] = [];
        const unsubscribe = worker.subscribeMemberships(id => events.push(id));
        worker.saveMembership({ ...initial, ...change });
        expect(worker.membershipGeneration(initial.backendId)).not.toBe(generation);
        expect(worker.membership(initial.backendId)!.createdAt).toBe(createdAt);
        expect(events).toEqual([initial.backendId]);
        unsubscribe();
    } finally {
        worker.close();
        rmSync(directory, { recursive: true, force: true });
    }
});

test('removal and re-pair rotate identity even with identical credentials', () => {
    const directory = mkdtempSync(join(tmpdir(), 'clo1027-enrollment-'));
    const worker = new WorkerStore(directory);
    try {
        worker.saveMembership(initial);
        const generation = worker.membershipGeneration(initial.backendId);
        worker.removeMembership(initial.backendId);
        expect(worker.membershipGeneration(initial.backendId)).toBeUndefined();
        worker.saveMembership(initial);
        expect(worker.membershipGeneration(initial.backendId)).not.toBe(generation);
    } finally {
        worker.close();
        rmSync(directory, { recursive: true, force: true });
    }
});
