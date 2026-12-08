import { expect, it } from 'vitest';

import { computerHelperFailed, computerIssue, recordComputerResult } from './diagnostics';

it('tracks only structured helper diagnoses and clears resolved failures', () => {
    computerHelperFailed();
    expect(computerIssue()).toBe('helper');
    recordComputerResult('get_app_state', { isError: true, diagnostic: 'window', content: [{ text: 'private' }] });
    expect(computerIssue()).toBe('window');
    recordComputerResult('get_app_state', { isError: false });
    expect(computerIssue()).toBe('window');
    recordComputerResult('get_app_state', { isError: false, observation: 'window' });
    expect(computerIssue()).toBeUndefined();
    recordComputerResult('screenshot', { isError: true, content: [{ text: 'Screen Recording is not granted' }] });
    expect(computerIssue()).toBe('other');
    recordComputerResult('screenshot', { isError: true, diagnostic: 'screen' });
    expect(computerIssue()).toBe('screen');
    recordComputerResult('window_screenshot', { isError: false });
    expect(computerIssue()).toBe('screen');
    recordComputerResult('window_screenshot', { isError: false, content: [{ type: 'image' }] });
    expect(computerIssue()).toBeUndefined();
});
