import { describe, expect, it, vi } from 'vitest';

import { AutomationsStore } from './AutomationsStore';
import { runAutomation } from './actions';
import { AutomationError } from './automationsApi';
import { AutomationDraft } from './draft';

import type { AutomationDetail, AutomationDocument, AutomationRunDetail } from '@clowdy/protocol';
import type { Backends } from '../backends/backendsStore';

const DOCUMENT: AutomationDocument = {
    name: 'Upkeep',
    triggers: [{ type: 'manual' }],
    where: { device: 'Mac' },
    flow: [{ agent: 'a', do: 'Work' }],
};
const detail = (version: number, description?: string, more: Partial<AutomationDetail> = {}) =>
    ({
        id: 'a1',
        name: 'Upkeep',
        version,
        verifiedVersion: version,
        document: { ...DOCUMENT, ...(description && { description }) },
        updatedBy: { kind: 'person', userId: 'u', name: 'Max' },
        versions: [],
        changes: [],
        problems: [],
        warnings: [],
        ...more,
    }) as unknown as AutomationDetail;
const lost = () => new AutomationError('No answer', 0);
const revision = (automations: number, runs = 1, now = Date.now()) => ({
    automations,
    runs,
    waitingRuns: 0,
    notVerified: 0,
    now,
});

function setUp() {
    const backends = { directories: new Map(), connections: [], bridge: undefined } as unknown as Backends;
    const store = new AutomationsStore(backends, 'c', 's', () => undefined);
    const api = store.api;
    return { store, api };
}
/** An answer that comes when the test says so. */
function later<T>() {
    let answer!: (value: T) => void;
    const promise = new Promise<T>(resolve => (answer = resolve));
    return { promise, answer };
}
const typed = (draft: AutomationDraft, description: string) => draft.change({ ...draft.document, description });

describe('a save and what Cloud has', () => {
    it('should show the version of an agent that was saved before the answer came', async () => {
        const { store, api } = setUp();
        const draft = new AutomationDraft(store, DOCUMENT, detail(1));
        typed(draft, 'Mine');
        const saved = later<AutomationDetail>();
        api.save = () => saved.promise;

        const saving = draft.save();
        const newest = detail(3, 'By an agent', { verifiedVersion: 2 });
        store.putAutomation(newest);
        draft.follow(newest);
        saved.answer(detail(2, 'Mine'));
        await saving;

        expect([draft.base?.version, draft.base?.verifiedVersion, draft.document.description]).toEqual([
            3,
            2,
            'By an agent',
        ]);
    });

    it('should know its own save again when the answer was lost', async () => {
        const { store, api } = setUp();
        const draft = new AutomationDraft(store, DOCUMENT, detail(1));
        typed(draft, 'Mine');
        api.save = () => Promise.reject(lost());
        await draft.save();
        typed(draft, 'Mine and more');

        draft.follow(detail(2, 'Mine'));

        expect([draft.newer, draft.base?.version, draft.document.description, draft.isChanged]).toEqual([
            undefined,
            2,
            'Mine and more',
            true,
        ]);
    });

    it('should save over its own lost version, and not over the one of somebody else', async () => {
        const { store, api } = setUp();
        const newer = new AutomationError('', 409, { reason: 'newer_version' });
        const read = vi.fn(async () => detail(2, 'Mine'));
        const save = vi
            .fn<typeof api.save>()
            .mockRejectedValueOnce(lost())
            .mockRejectedValueOnce(newer)
            .mockResolvedValueOnce(detail(3, 'More'))
            .mockRejectedValueOnce(newer);
        Object.assign(api, { read, save });
        const draft = new AutomationDraft(store, DOCUMENT, detail(1));
        typed(draft, 'Mine');
        await draft.save();
        typed(draft, 'More');

        const own = await draft.save();
        typed(draft, 'Again');
        read.mockResolvedValue(detail(4, 'Theirs'));
        const other = await draft.save();

        expect([own?.version, save.mock.calls[2]![2], other, draft.newer?.version]).toEqual([3, 2, undefined, 4]);
    });

    it('should find the new automation whose answer was lost, and save the rest as its next version', async () => {
        const { store, api } = setUp();
        const create = vi.fn<typeof api.create>().mockRejectedValueOnce(lost()).mockResolvedValueOnce(detail(1));
        const save = vi.fn<typeof api.save>().mockResolvedValueOnce(detail(2, 'More'));
        Object.assign(api, { create, save });
        const draft = new AutomationDraft(store, DOCUMENT);
        await draft.save();
        typed(draft, 'More');

        const saved = await draft.save();

        expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
        expect([saved?.version, save.mock.calls[0]![2]]).toEqual([2, 1]);
    });
});

describe('answers that come late or not at all', () => {
    it('should read again what failed, though the numbers stay the same', async () => {
        const { store, api } = setUp();
        api.revision = async () => revision(1);
        api.readRun = vi
            .fn()
            .mockRejectedValueOnce(lost())
            .mockResolvedValue({ id: 'r1', revision: 5, state: 'succeeded' } as AutomationRunDetail);
        await store.ask();
        const stop = store.followRun('r1');
        await vi.waitFor(() => expect(store.runDetails.get('r1')?.failure).toBeDefined());

        await store.ask();

        await vi.waitFor(() => expect(store.runDetails.get('r1')?.value?.state).toBe('succeeded'));
        stop();
    });

    it('should not put an older state of a run or an automation over a newer one', async () => {
        const { store, api } = setUp();
        const runs = [later<AutomationRunDetail>(), later<AutomationRunDetail>()];
        api.readRun = vi.fn().mockReturnValueOnce(runs[0]!.promise).mockReturnValueOnce(runs[1]!.promise);
        const automations = [later<AutomationDetail>(), later<AutomationDetail>()];
        api.read = vi.fn().mockReturnValueOnce(automations[0]!.promise).mockReturnValueOnce(automations[1]!.promise);

        const reads = [
            store.readRun('r1'),
            store.readRun('r1'),
            store.readAutomation('a1'),
            store.readAutomation('a1'),
        ];
        runs[1]!.answer({ id: 'r1', revision: 6, state: 'succeeded' } as AutomationRunDetail);
        automations[1]!.answer(detail(1, undefined, { enabled: true }));
        await Promise.all([reads[1], reads[3]]);
        runs[0]!.answer({ id: 'r1', revision: 5, state: 'running' } as AutomationRunDetail);
        automations[0]!.answer(detail(1, undefined, { enabled: false }));
        await Promise.all(reads);

        expect([store.runDetails.get('r1')?.value?.state, store.details.get('a1')?.value?.enabled]).toEqual([
            'succeeded',
            true,
        ]);
    });

    it('should read again when an action answered during a read', async () => {
        const { store, api } = setUp();
        const first = later<AutomationDetail>();
        api.read = vi
            .fn()
            .mockReturnValueOnce(first.promise)
            .mockResolvedValueOnce(detail(1, undefined, { enabled: true }));

        const reading = store.readAutomation('a1');
        store.putAutomation(detail(1, undefined, { enabled: true }));
        first.answer(detail(1, undefined, { enabled: false }));
        await reading;

        expect([store.details.get('a1')?.value?.enabled, vi.mocked(api.read).mock.calls.length]).toEqual([true, 2]);
    });

    it('should notice that the device of a finished run is back', async () => {
        const { store, api } = setUp();
        const run = { id: 'r1', revision: 1, state: 'cancelled', device: { online: false } } as AutomationRunDetail;
        api.revision = async () => revision(1);
        api.readRun = async () => run;
        store.followRun('r1');
        await store.ask();
        await store.ask();

        api.readRun = async () => ({ ...run, device: { ...run.device, online: true } });
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
        await store.ask();
        vi.mocked(Date.now).mockRestore();

        await vi.waitFor(() => expect(store.runDetails.get('r1')?.value?.device.online).toBe(true));
    });

    it('should press Run with the same key until an answer comes', async () => {
        const { store, api } = setUp();
        const keys: string[] = [];
        const answers: (Error | object)[] = [
            lost(),
            new AutomationError('', 502),
            {},
            new AutomationError('', 409),
            {},
        ];
        api.run = async (_id, key) => {
            keys.push(key);
            const answer = answers.shift()!;
            if (answer instanceof Error) throw answer;
            return answer as never;
        };

        for (let press = 0; press < 5; press++) await runAutomation(store, detail(1));

        expect(keys.map(key => keys.indexOf(key))).toEqual([0, 0, 0, 3, 4]);
    });

    it('should take the time from Cloud', async () => {
        const { store, api } = setUp();
        api.revision = async () => revision(1, 1, Date.now() - 3_600_000);

        await store.ask();

        expect(Math.round((Date.now() - store.now()) / 60_000)).toBe(60);
    });
});
