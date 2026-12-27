// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { changeComparisonBase } from './changeComparisonBase';
import { gitFactsOf } from './gitFacts';

import type { RootStore } from '../../stores';

vi.mock('./GitFailureDialog', () => ({ showGitFailure: vi.fn() }));

describe('changeComparisonBase', () => {
    it('routes commands through root.commandFor for any device instead of bare transport.command', async () => {
        const remoteBase = new FixtureTransport();
        const bareCommand = vi.spyOn(remoteBase, 'command');
        const remoteTransport = overrideTransport(remoteBase, { isLocal: false });
        const commandFor = vi.fn(async () => ({ ok: true as const, requestId: 'req_1', data: {} }));
        const root = {
            transport: new FixtureTransport(),
            transportFor: () => remoteTransport,
            commandFor,
        } as unknown as RootStore;

        const key = { projectId: 'prj_remote', folderId: 'fld_remote' };
        const facts = gitFactsOf(remoteTransport).of(key);
        vi.spyOn(facts.status, 'refresh').mockResolvedValue(undefined);

        await changeComparisonBase(root, facts, 'develop');

        expect(commandFor).toHaveBeenCalledExactlyOnceWith(remoteTransport, {
            type: 'project.updateFolder',
            projectId: 'prj_remote',
            folderId: 'fld_remote',
            settings: { baseBranch: 'develop' },
        });
        expect(bareCommand).not.toHaveBeenCalled();
    });
});
