import { describe, expect, it } from 'vitest';

import { triggersText } from './text';

import type { AutomationScheduleEvery } from '@clowdy/protocol';

describe('an interval in words', () => {
    it.each<[AutomationScheduleEvery, string]>([
        [{ minutes: 1 }, 'Every minute'],
        [{ minutes: 90 }, 'Every 90 minutes'],
        [{ hours: 1 }, 'Every hour'],
        [{ hours: 6 }, 'Every 6 hours'],
        [{ hours: 24 }, 'Once a day'],
        [{ hours: 36 }, 'Every 36 hours'],
        [{ hours: 72 }, 'Every 3 days'],
        [{ hours: 168 }, 'Once a week'],
    ])('should say %o as %s', (every, text) => {
        expect(triggersText([{ type: 'schedule', every }])).toBe(text);
    });
});
