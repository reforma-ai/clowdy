// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';

import { CommitList } from './CommitList';

import type { GitCommit } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const container = document.createElement('div');
document.body.appendChild(container);
const root = createRoot(container);
const commits: GitCommit[] = Array.from({ length: 6 }, (_, i) => ({
    sha: `commit-${i}`,
    shortSha: `${i}`,
    subject: `Subject ${i}`,
    author: 'Author',
    committedAt: 0,
}));

afterEach(async () => {
    await act(async () => root.render(null));
});

it('shows an empty list without a disclosure', async () => {
    await act(async () => root.render(<CommitList commits={[]} total={0} />));
    expect(container.querySelectorAll('[data-summary-row-key]')).toHaveLength(0);
    expect(container.querySelector('[data-key="show-all"]')).toBeNull();
});

it('shows five commits without a disclosure at the limit', async () => {
    await act(async () => root.render(<CommitList commits={commits.slice(0, 5)} total={5} />));
    expect(container.querySelectorAll('[data-summary-row-key]')).toHaveLength(5);
    expect(container.querySelector('[data-key="show-all"]')).toBeNull();
});

it('shows five commits and expands a longer read-only list', async () => {
    await act(async () => root.render(<CommitList commits={commits} total={6} />));
    expect(container.querySelectorAll('[data-summary-row-key]')).toHaveLength(5);
    const disclosure = container.querySelector<HTMLElement>('[data-key="show-all"]')!;
    expect(disclosure).not.toBeNull();
    await act(async () => {
        disclosure.focus();
        disclosure.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        disclosure.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    });
    expect(container.querySelectorAll('[data-summary-row-key]')).toHaveLength(6);
});
