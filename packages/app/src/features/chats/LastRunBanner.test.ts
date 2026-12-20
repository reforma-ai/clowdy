import { describe, expect, it } from 'vitest';

import { restingItems } from './LastRunBanner';

import type { Run, StreamItem } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

const ITEMS: StreamItem[] = [];

/** A stream whose items throw when read, as proof they were not. */
const unreadable = (status: RunStream['status']) =>
    ({
        status,
        get items(): StreamItem[] {
            throw new Error('the items were read');
        },
    }) as unknown as RunStream;
const stream = (status: RunStream['status']) => ({ status, items: ITEMS }) as unknown as RunStream;
const runOf = (status: Run['status']) => ({ status }) as Run;

describe('restingItems', () => {
    it('gives the items of a loaded stream while the run rests, or while there is no run', () => {
        expect(restingItems(runOf('succeeded'), stream('ready'))).toBe(ITEMS);
        expect(restingItems(runOf('waiting_background'), stream('ready'))).toBe(ITEMS);
        expect(restingItems(undefined, stream('ready'))).toBe(ITEMS);
    });

    it('does not read the items while the run works, so a streamed chunk draws nothing', () => {
        expect(restingItems(runOf('running'), unreadable('ready'))).toBeUndefined();
        expect(restingItems(runOf('waiting_user'), unreadable('ready'))).toBeUndefined();
    });

    it('gives nothing while the stream is not loaded, and does not read it', () => {
        expect(restingItems(runOf('succeeded'), unreadable('loading'))).toBeUndefined();
        expect(restingItems(runOf('succeeded'), undefined)).toBeUndefined();
    });
});
