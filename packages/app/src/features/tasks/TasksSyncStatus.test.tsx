// @vitest-environment happy-dom
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SYNC_SIGN_DELAY_MS, TasksSyncStatus } from './TasksSyncStatus';

import type { BackendTaskSource } from '../backends/taskSource';

let container: HTMLDivElement;
let root: Root;
const source = observable({ offline: '', waitingChanges: 0, reconnect: () => undefined });
const sign = () => container.querySelector<HTMLElement>('[data-sync-status]');
const change = (next: Partial<typeof source>) => act(() => runInAction(() => Object.assign(source, next)));
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root.render(<TasksSyncStatus source={source as unknown as BackendTaskSource} />));
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
});

it('shows only changes that wait longer than an ordinary save', () => {
    expect(sign()).toBeNull();

    change({ waitingChanges: 2 });
    pass(SYNC_SIGN_DELAY_MS - 1);
    expect(sign()).toBeNull();

    pass(1);
    expect(sign()?.dataset.syncStatus).toBe('waiting');
    expect(sign()?.textContent).toContain('2');

    change({ waitingChanges: 0 });
    expect(sign()).toBeNull();
});

it('says at once that the board is offline, and how many changes wait', () => {
    change({ offline: 'The backend does not answer', waitingChanges: 1 });

    expect(sign()?.dataset.syncStatus).toBe('offline');
    expect(sign()?.textContent).toContain('1');
    change({ offline: '', waitingChanges: 0 });
});
