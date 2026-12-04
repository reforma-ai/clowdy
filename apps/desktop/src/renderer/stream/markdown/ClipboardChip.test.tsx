// @vitest-environment happy-dom
import { Window } from 'happy-dom';
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { ClipboardChip, useCopyMessageSelection } from './ClipboardChip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Message() {
    const ref = useRef<HTMLDivElement>(null);
    useCopyMessageSelection(ref);
    return (
        <div ref={ref}>
            <ClipboardChip mention={{ id: 'item', label: 'Item', kind: 'task', trigger: '@' }}>Item</ClipboardChip>
        </div>
    );
}

it('preserves a selected mention when copying from another document', async () => {
    const child = new Window();
    const host = child.document.createElement('div');
    child.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    await act(async () => root.render(<Message />));
    const chip = child.document.querySelector('[data-copy-chip-id]')!;
    const range = child.document.createRange();
    range.selectNodeContents(chip);
    child.document.getSelection()!.addRange(range);
    const values: Record<string, string> = {};
    const event = new child.Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
        value: {
            setData: (type: string, value: string) => {
                values[type] = value;
            },
        },
    });
    child.document.body.dispatchEvent(event);
    expect(values['text/plain']).toBe('Item');
    expect(values['text/html']).toContain('data-type="composerMention"');
    expect(event.defaultPrevented).toBe(true);
    await act(async () => root.unmount());
    await child.happyDOM.close();
});

it('keeps parent document copying active when a child document unmounts', async () => {
    const child = new Window();
    const host = document.createElement('div');
    const childHost = child.document.createElement('div');
    document.body.append(host);
    child.document.body.append(childHost);
    const root = createRoot(host);
    const childRoot = createRoot(childHost as unknown as HTMLElement);
    await act(async () => {
        root.render(<Message />);
        childRoot.render(<Message />);
    });
    await act(async () => childRoot.unmount());
    const chip = host.querySelector('[data-copy-chip-id]')!;
    const range = document.createRange();
    range.selectNodeContents(chip);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    const values: Record<string, string> = {};
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
        value: {
            setData: (type: string, value: string) => {
                values[type] = value;
            },
        },
    });
    document.body.dispatchEvent(event);
    expect(values['text/plain']).toBe('Item');
    expect(values['text/html']).toContain('data-type="composerMention"');
    expect(event.defaultPrevented).toBe(true);
    await act(async () => root.unmount());
    document.getSelection()!.removeAllRanges();
    host.remove();
    await child.happyDOM.close();
});
