import { describe, expect, it } from 'vitest';

import { automationLine, ciLine, workflowLine, worstOutcome } from './threadMessages';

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

describe('ciLine', () => {
    const line = (state: 'passed' | 'failed' | 'missing', merged?: true) =>
        ciLine({ kind: 'ci', title: '#12 Fix login', url: 'https://github.com/acme/app/pull/12', state, merged });

    it('says how the CI ended', () => {
        expect(line('passed')).toBe('CI passed: #12 Fix login');
        expect(line('missing')).toBe('No CI result: #12 Fix login');
    });

    it('says that the pull request was merged, with how its runs ended when there are any', () => {
        expect(line('passed', true)).toBe('Merged, CI passed: #12 Fix login');
        expect(line('failed', true)).toBe('Merged, CI failed: #12 Fix login');
        expect(line('missing', true)).toBe('Merged: #12 Fix login');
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

describe('automationLine', () => {
    it('names the automation and the step as one plain line', () => {
        expect(
            automationLine({
                kind: 'automation',
                runId: 'atr_1',
                automationName: 'Deploy',
                stepId: 'test',
            })
        ).toBe('Automation Deploy, step test');
    });
});
