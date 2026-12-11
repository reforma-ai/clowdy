// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PasswordInput } from './PasswordInput';

let host: HTMLDivElement;
let root: Root;

const input = () => host.querySelector<HTMLInputElement>('input')!;
const toggle = () => host.querySelector<HTMLButtonElement>('button')!;

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
});

afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
});

describe('PasswordInput', () => {
    it('should hide the password until the eye button shows it', async () => {
        await act(async () => root.render(<PasswordInput aria-label="Password" autoComplete="new-password" />));

        expect(input().type).toBe('password');
        expect(input().autocomplete).toBe('new-password');
        expect(toggle().type).toBe('button');

        await act(async () => toggle().click());

        expect(input().type).toBe('text');

        await act(async () => toggle().click());

        expect(input().type).toBe('password');
    });

    it('should fill as a current password by default', async () => {
        await act(async () => root.render(<PasswordInput aria-label="Password" />));

        expect(input().autocomplete).toBe('current-password');
    });
});
