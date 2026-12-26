import { EventEmitter } from 'node:events';
import { type BrowserWindow, dialog, webContents } from 'electron';
import { expect, test, vi } from 'vitest';

import { attachRendererRecovery } from './rendererRecovery';

vi.mock('electron', () => ({
    dialog: { showMessageBox: vi.fn() },
    webContents: { getAllWebContents: vi.fn() },
}));

function windowFixture() {
    const contents = Object.assign(new EventEmitter(), {
        isDestroyed: vi.fn(() => false),
        getOSProcessId: vi.fn(() => 1234),
        forcefullyCrashRenderer: vi.fn(),
        reload: vi.fn(),
    });
    const window = { webContents: contents, isVisible: vi.fn(() => true) };
    const confirm = Promise.withResolvers<{ response: number; checkboxChecked: boolean }>();
    const showMessageBox = vi.mocked(dialog.showMessageBox).mockReset().mockReturnValue(confirm.promise);
    const other = { getOSProcessId: () => 4321 };
    vi.mocked(webContents.getAllWebContents).mockReturnValue([contents, other] as never);
    attachRendererRecovery(window as unknown as BrowserWindow);

    return {
        contents,
        window,
        other,
        showMessageBox,
        answer: async (response: number) => {
            confirm.resolve({ response, checkboxChecked: false });
            await new Promise<void>(resolve => setImmediate(resolve));
        },
    };
}

test('asks once and replaces only the unresponsive renderer when the user reloads', async () => {
    const { contents, showMessageBox, answer } = windowFixture();
    contents.emit('unresponsive');
    contents.emit('unresponsive');

    expect(showMessageBox).toHaveBeenCalledOnce();
    expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
    await answer(1);

    expect(contents.forcefullyCrashRenderer).toHaveBeenCalledOnce();
    expect(contents.reload).not.toHaveBeenCalled();
    contents.emit('render-process-gone');
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(contents.forcefullyCrashRenderer).toHaveBeenCalledBefore(contents.reload);
    expect(contents.reload).toHaveBeenCalledOnce();
});

test('does not force a crash when another page has joined the renderer process', async () => {
    const { contents, other, answer } = windowFixture();
    contents.emit('unresponsive');
    other.getOSProcessId = () => 1234;
    await answer(1);

    expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
    expect(contents.reload).toHaveBeenCalledOnce();
});

test('leaves the renderer alone when the user cancels', async () => {
    const { contents, answer } = windowFixture();
    contents.emit('unresponsive');
    await answer(0);

    expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
    expect(contents.reload).not.toHaveBeenCalled();
});

test('ignores confirmation for a renderer that was already replaced', async () => {
    const { contents, answer } = windowFixture();
    contents.emit('unresponsive');
    contents.getOSProcessId.mockReturnValue(4321);
    await answer(1);

    expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
    expect(contents.reload).not.toHaveBeenCalled();
});

test.each(['responsive', 'did-start-loading', 'render-process-gone', 'destroyed'])(
    'dismisses stale recovery after %s',
    async event => {
        const { contents, showMessageBox, answer } = windowFixture();
        contents.emit('unresponsive');
        contents.emit(event);
        await answer(1);

        expect(showMessageBox).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                signal: expect.objectContaining({ aborted: true }),
            })
        );
        expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled();
        expect(contents.reload).not.toHaveBeenCalled();
    }
);
