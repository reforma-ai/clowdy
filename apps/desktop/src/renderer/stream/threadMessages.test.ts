import { describe, expect, it } from 'vitest';

import { workflowLine, worstOutcome } from './threadMessages';

describe('worstOutcome', () => {
    it('is the one outcome when the threads share it', () => {
        expect(worstOutcome([{ outcome: 'finished' }])).toBe('finished');
        expect(worstOutcome([{ outcome: 'failed' }, { outcome: 'failed' }])).toBe('failed');
        expect(worstOutcome([{ outcome: 'interrupted' }])).toBe('interrupted');
    });

    it('lets a failure show over an interruption, and an interruption over a finish', () => {
        expect(worstOutcome([{ outcome: 'finished' }, { outcome: 'interrupted' }])).toBe('interrupted');
        expect(worstOutcome([{ outcome: 'interrupted' }, { outcome: 'failed' }, { outcome: 'finished' }])).toBe(
            'failed'
        );
    });
});

describe('workflowLine', () => {
    it('says which workflow ended and how, as one plain line', () => {
        const line = (state: 'succeeded' | 'failed' | 'cancelled' | 'interrupted') =>
            workflowLine({ kind: 'workflow', runId: 'wfr_1', name: 'review-change', state });

        expect(line('succeeded')).toBe('Workflow review-change succeeded');
        expect(line('failed')).toBe('Workflow review-change failed');
        expect(line('cancelled')).toBe('Workflow review-change was cancelled');
        expect(line('interrupted')).toBe('Workflow review-change was interrupted');
    });
});
