// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { filesStoreOf } from '../../features/files/useFilesStore';
import { terminalsStoreOf } from '../../features/terminal/useTerminalsStore';
import { RootStore, RootStoreProvider } from '../../stores';
import { UserBubble } from '../UserBubble';
import { QuoteReferenceChip, quotePreviewLines } from './QuoteReferenceChip';

import type { QuoteReference } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const memory = () => {
    const data = new Map<string, string>();
    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        removeItem: (key: string) => void data.delete(key),
    };
};

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });

const press = (target: Element | null | undefined) =>
    act(async () => {
        target?.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target?.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement | null | undefined)?.click();
    });

describe('quotePreviewLines', () => {
    it('keeps short snippets intact and caps long snippets with remaining line count', () => {
        expect(quotePreviewLines('line 1\nline 2')).toEqual({ snippet: 'line 1\nline 2', hiddenLines: 0 });

        const many = Array.from({ length: 14 }, (_, i) => `row ${i + 1}`).join('\n');
        const result = quotePreviewLines(many);
        expect(result.snippet.split('\n')).toHaveLength(10);
        expect(result.hiddenLines).toBe(4);
    });
});

describe('QuoteReferenceChip in UserBubble', () => {
    let container: HTMLDivElement;
    let root: Root;
    let store: RootStore;

    beforeEach(async () => {
        store = new RootStore(new FixtureTransport(), { storage: memory() });
        await store.load();
        await settle();
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        terminalsStoreOf(store.transport).dispose();
        store.dispose();
    });

    it('renders a terminal quote chip with tab name and lines, and opens that terminal on click', async () => {
        const folder = store.selectedProject!.project.folders[0]!;
        const terminals = terminalsStoreOf(store.transport);
        const first = (await terminals.start(FIXTURE_PROJECT_ID, folder.id))!;
        const second = (await terminals.start(FIXTURE_PROJECT_ID, folder.id))!;
        terminals.select(second);

        const quote: QuoteReference = {
            id: 'qt_term',
            kind: 'terminal',
            label: 'zsh',
            terminalId: first.id,
            path: first.info.logPath,
            from: 548,
            to: 552,
            text: 'error: Module not found',
        };

        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    <UserBubble text="Look at `quote:qt_term`" quotes={[quote]} at={0} />
                </RootStoreProvider>
            );
        });

        const chip = container.querySelector<HTMLButtonElement>('button[data-chip]');
        expect(chip?.textContent).toBe('zsh (548-552)');

        await press(chip);
        await settle();

        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
        expect(ui.sidePanelOpen).toBe(true);
        expect(ui.sidePanelTab).toBe('terminal');
        expect(terminals.activeOf(FIXTURE_PROJECT_ID, folder.id)?.id).toBe(first.id);
    });

    it('notifies quietly when clicking a terminal quote whose session is no longer open', async () => {
        const info = vi.spyOn(toast, 'info').mockImplementation(() => '');
        const quote: QuoteReference = {
            id: 'qt_gone',
            kind: 'terminal',
            label: 'zsh',
            terminalId: 'trm_missing',
            from: 10,
            to: 12,
            text: 'done',
        };

        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    <UserBubble text="`quote:qt_gone`" quotes={[quote]} at={0} />
                </RootStoreProvider>
            );
        });

        const chip = container.querySelector<HTMLButtonElement>('button[data-chip]');
        expect(chip?.textContent).toBe('zsh (10-12)');

        await press(chip);
        await settle();

        expect(info).toHaveBeenCalledWith({ message: 'That terminal is no longer open' });
        info.mockRestore();
    });

    it('renders a file quote chip and opens the file in Files tab at the quoted line on click', async () => {
        const quote: QuoteReference = {
            id: 'qt_file',
            kind: 'file',
            path: 'src/booking/price.ts',
            from: 2,
            to: 4,
            text: 'const total = 0;',
        };

        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    <UserBubble text="Why this? `quote:qt_file`" quotes={[quote]} at={0} />
                </RootStoreProvider>
            );
        });

        const chip = container.querySelector<HTMLButtonElement>('button[data-chip]');
        expect(chip?.textContent).toBe('price.ts (2-4)');

        await press(chip);
        await settle();
        await settle();

        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
        expect(ui.sidePanelOpen).toBe(true);
        expect(ui.sidePanelTab).toBe('files');
        const manager = filesStoreOf(store).managerOf(
            FIXTURE_PROJECT_ID,
            { folder: store.selectedProject!.project.folders[0]! },
            'files'
        );
        expect(manager.tabs.active?.path).toBe('src/booking/price.ts');
    });

    it('excludes composer quote chips from the keyboard tab order', async () => {
        const quote: QuoteReference = {
            id: 'qt_comp',
            kind: 'terminal',
            label: 'zsh',
            terminalId: 'trm_1',
            from: 1,
            to: 2,
            text: 'ok',
        };

        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    <QuoteReferenceChip quote={quote} inComposer />
                </RootStoreProvider>
            );
        });

        const chip = container.querySelector<HTMLButtonElement>('button[data-chip]');
        expect(chip?.getAttribute('tabindex')).toBe('-1');
    });
});
