import { afterEach, expect, it, vi } from 'vitest';

import { createHostedStreamViewer } from './hostedStreamViewer';

import type { HostedBrowserRequest, HostedBrowserTarget } from '@clowdy/protocol';
import type { HostedBrowserStreamControl } from '@clowdy/protocol/hostedBrowserStream';
import type { HostedBrowserStreamHandlers } from '../../daemon/hostedBrowserStream';
import type { Transport } from '../../daemon/transport';

const frame = {
    sequence: 1,
    revision: 0,
    format: 'jpeg' as const,
    data: new Uint8Array([255, 216]),
    url: 'http://fixture/',
    controls: { canGoBack: false, canGoForward: true, viewport: null },
    crop: { x: 0, y: 0, width: 800, height: 600 },
};
afterEach(() => vi.restoreAllMocks());
function fixture(
    keyboard = false,
    pointer = false,
    pipeline = false,
    target?: HostedBrowserTarget,
    manualPlace?: import('../../daemon/transport').PlaceRef
) {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    let handlers!: HostedBrowserStreamHandlers;
    const connection = {
        acknowledge: vi.fn(() => true),
        control: vi.fn((_action: HostedBrowserStreamControl, _revision: number) => true),
        close: vi.fn(),
    };
    const request = vi.fn(async (_project: string, _action: HostedBrowserRequest) => ({
        ...(keyboard ? { keyboard: true as const } : {}),
        ...(pointer ? { pointer: true as const } : {}),
        ...(pipeline ? { inputWindow: 4 as const } : {}),
    }));
    const attach = vi.fn((_project: string, _session: string, current: HostedBrowserStreamHandlers) => {
        handlers = current;
        return connection;
    });
    const transport = {
        hostedBrowser: request,
        openHostedBrowserStream: attach,
        hostedBrowserGeneration: 0,
    } as unknown as Transport;
    const show = vi.fn();
    const fail = vi.fn();
    const support = vi.fn();
    const disarm = vi.fn();
    const viewer = createHostedStreamViewer(
        transport,
        'prj_fixture',
        '0|fixture',
        show,
        fail,
        () => {},
        support,
        disarm,
        () => {},
        target,
        manualPlace
    );
    return {
        viewer,
        support,
        disarm,
        transport,
        connection,
        request,
        attach,
        show,
        fail,
        revoke,
        frame: () => handlers.onFrame(frame),
        handlers: () => handlers,
        result: () => handlers.onControlResult?.({ type: 'control-result', version: 1, id: 1, status: 'ok' }),
    };
}
it('attaches after owner HTTP open and acknowledges only the rendered current frame', async () => {
    const f = fixture();
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    expect(f.attach.mock.calls[0].slice(0, 2)).toEqual(['prj_fixture', f.request.mock.calls[0][1].sessionId]);
    f.frame();
    expect(f.connection.acknowledge).not.toHaveBeenCalled();
    f.viewer.rendered('blob:old');
    expect(f.connection.acknowledge).not.toHaveBeenCalled();
    f.viewer.rendered('blob:fixture');
    expect(f.connection.acknowledge).toHaveBeenCalledWith(1);
    f.viewer.close();
    expect(f.revoke).toHaveBeenCalledWith('blob:fixture');
});
it('detaches and reattaches the same retained tab without HTTP reopen, explicit close releases it', async () => {
    const f = fixture();
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.detach();
    const again = createHostedStreamViewer(f.transport, 'prj_fixture', '0|fixture', f.show, f.fail);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.attach.mock.calls[1][1]).toBe(f.attach.mock.calls[0][1]);
    again.close();
    again.detach();
    const third = createHostedStreamViewer(f.transport, 'prj_fixture', '0|fixture', f.show, f.fail);
    expect(f.attach).toHaveBeenCalledTimes(2);
    third.close();
});
it('coalesces a single delayed scroll while controls wait, without waiting for another frame', async () => {
    const f = fixture();
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.viewer.send({ action: 'click', x: 0.5, y: 0.5 });
    f.viewer.send({ action: 'scroll', x: 0.5, y: 0.5, deltaY: 100 });
    f.viewer.send({ action: 'scroll', x: 0.5, y: 0.5, deltaY: 150 });
    expect(f.connection.control).toHaveBeenCalledTimes(1);
    f.result();
    expect(f.connection.control.mock.calls[1]).toEqual([expect.objectContaining({ action: 'scroll', deltaY: 250 }), 0]);
    f.viewer.close();
});
it('ignores old stream delivery after detach and does not retain a changed auth generation', async () => {
    const f = fixture();
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    Object.assign(f.transport, { hostedBrowserGeneration: 1 });
    f.viewer.detach();
    f.frame();
    expect(f.show).not.toHaveBeenCalled();
    const again = createHostedStreamViewer(f.transport, 'prj_fixture', '1|fixture', f.show, f.fail);
    expect(f.attach).toHaveBeenCalledTimes(1);
    again.close();
});

it('explicit retry ignores stale attachment callbacks and never opens into a changed auth generation', async () => {
    const f = fixture();
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    const old = f.handlers();
    old.onError(new Error('Expired'));
    expect(f.request).toHaveBeenCalledTimes(1);
    f.viewer.send({ action: 'open', url: 'http://fixture/next' });
    await Promise.resolve();
    old.onFrame(frame);
    old.onError(new Error('Late error'));
    expect(f.show).not.toHaveBeenCalled();
    expect(f.fail).toHaveBeenCalledTimes(1);
    f.frame();
    expect(f.show).toHaveBeenCalledTimes(1);
    Object.assign(f.transport, { hostedBrowserGeneration: 1 });
    f.viewer.send({ action: 'open', url: 'http://fixture/other' });
    expect(f.request).toHaveBeenCalledTimes(2);
    f.viewer.close();
    expect(f.request).toHaveBeenCalledTimes(2);
});

it('coalesces Auto resize and refuses old geometry input until a matching frame is rendered', async () => {
    const f = fixture();
    f.viewer.resize({ width: 650, height: 602 });
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    expect(f.connection.control.mock.calls[0]).toEqual([
        expect.objectContaining({ action: 'viewport', viewport: null, autoSize: { width: 650, height: 602 } }),
        0,
    ]);
    f.viewer.send({ action: 'click', x: 0.5, y: 0.5 });
    f.viewer.resize({ width: 420, height: 602 });
    f.viewer.resize({ width: 320, height: 602 });
    f.result();
    expect(f.connection.control.mock.calls[1][0]).toMatchObject({ autoSize: { width: 320, height: 602 } });
    f.result();
    f.viewer.send({ action: 'click', x: 0.5, y: 0.5 });
    expect(f.connection.control).toHaveBeenCalledTimes(2);
    f.handlers().onFrame({ ...frame, sequence: 2, revision: 2, crop: { x: 0, y: 0, width: 320, height: 602 } });
    f.viewer.rendered('blob:fixture');
    f.viewer.send({ action: 'click', x: 0.5, y: 0.5 });
    expect(f.connection.control.mock.calls[2]).toEqual([
        expect.objectContaining({ action: 'click', x: 0.5, y: 0.5 }),
        2,
    ]);
    f.viewer.close();
});

it('keeps mobile emulation during panel resize and restores measured Auto size explicitly', async () => {
    const f = fixture();
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.handlers().onFrame({
        ...frame,
        controls: { ...frame.controls, viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true } },
    });
    f.viewer.rendered('blob:fixture');
    f.viewer.resize({ width: 320, height: 602 });
    expect(f.connection.control).not.toHaveBeenCalled();
    f.viewer.send({ action: 'viewport', viewport: null });
    expect(f.connection.control.mock.calls[0][0]).toMatchObject({
        viewport: null,
        autoSize: { width: 320, height: 602 },
    });
    f.viewer.close();
});

it('never sends keyboard controls without a fresh positive open marker', async () => {
    const f = fixture();
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    expect(f.viewer.keyboard({ action: 'type', text: 'No probe' })).toBe(false);
    expect(f.connection.control).not.toHaveBeenCalled();
    f.viewer.close();
});
it('keeps fast Unicode typing and editing in order independently of frame acknowledgements', async () => {
    const f = fixture(true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.viewer.send({ action: 'click', x: 0.5, y: 0.5 });
    f.viewer.keyboard({ action: 'type', text: 'Hello 世界🙂' });
    f.viewer.keyboard({ action: 'key', key: 'Backspace' });
    f.viewer.keyboard({ action: 'type', text: '!' });
    f.handlers().onFrame({ ...frame, sequence: 2 });
    f.viewer.rendered('blob:fixture');
    expect(f.connection.acknowledge.mock.calls).toEqual([[1], [2]]);
    f.result();
    f.result();
    f.result();
    f.result();
    expect(f.connection.control.mock.calls.map(([action]) => ({ ...action, sessionId: undefined }))).toEqual([
        { action: 'click', sessionId: undefined, x: 0.5, y: 0.5 },
        { action: 'type', sessionId: undefined, text: 'Hello 世界🙂' },
        { action: 'key', sessionId: undefined, key: 'Backspace' },
        { action: 'type', sessionId: undefined, text: '!' },
    ]);
    f.viewer.close();
});
it('retires typing on stale revision and never retries an ambiguous input result', async () => {
    const f = fixture(true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.viewer.keyboard({ action: 'type', text: 'first' });
    f.viewer.keyboard({ action: 'type', text: 'queued' });
    f.handlers().onFrame({ ...frame, sequence: 2, revision: 1 });
    f.viewer.rendered('blob:fixture');
    f.result();
    expect(f.connection.control).toHaveBeenCalledTimes(1);
    f.viewer.keyboard({ action: 'type', text: 'ambiguous' });
    f.viewer.keyboard({ action: 'type', text: 'never replay' });
    f.handlers().onControlResult?.({ type: 'control-result', version: 1, id: 2, status: 'conflict' });
    expect(f.viewer.keyboard({ action: 'type', text: 'retry' })).toBe(false);
    expect(f.connection.control).toHaveBeenCalledTimes(2);
    expect(f.disarm).toHaveBeenCalledOnce();
    expect(f.support).toHaveBeenLastCalledWith(true);
    f.viewer.send({ action: 'click', x: 0.25, y: 0.5 });
    expect(f.viewer.keyboard({ action: 'type', text: 'fresh' })).toBe(true);
    f.result();
    f.result();
    expect(
        f.connection.control.mock.calls.map(([action]) => (action.action === 'type' ? action.text : action.action))
    ).toEqual(['first', 'ambiguous', 'click', 'fresh']);
    f.viewer.close();
});
it('bounds delayed keyboard text without splitting Unicode surrogate pairs', async () => {
    const f = fixture(true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    expect(f.viewer.keyboard({ action: 'type', text: '🙂'.repeat(600) })).toBe(true);
    expect(f.connection.control.mock.calls[0][0]).toMatchObject({ text: '🙂'.repeat(512) });
    f.result();
    expect(f.connection.control.mock.calls[1][0]).toMatchObject({ text: '🙂'.repeat(88) });
    expect(f.viewer.keyboard({ action: 'type', text: 'discard queued text' })).toBe(true);
    expect(f.viewer.keyboard({ action: 'type', text: 'x'.repeat(9000) })).toBe(false);
    f.result();
    expect(f.connection.control).toHaveBeenCalledTimes(2);
    expect(f.viewer.keyboard({ action: 'type', text: 'before click' })).toBe(false);
    expect(f.support).toHaveBeenLastCalledWith(true);
    expect(f.disarm).toHaveBeenCalledOnce();
    f.viewer.send({ action: 'click', x: 0.5, y: 0.5 });
    expect(f.viewer.keyboard({ action: 'type', text: 'after overflow' })).toBe(true);
    f.result();
    f.result();
    expect(
        f.connection.control.mock.calls
            .slice(2)
            .map(([action]) => (action.action === 'type' ? action.text : action.action))
    ).toEqual(['click', 'after overflow']);
    f.viewer.close();
});

it('orders focus clicks with typing and admits typing while a same-revision image decodes', async () => {
    const f = fixture(true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.viewer.keyboard({ action: 'type', text: 'old field' });
    f.viewer.send({ action: 'click', x: 0.25, y: 0.75 });
    f.handlers().onFrame({ ...frame, sequence: 2 });
    expect(f.viewer.keyboard({ action: 'type', text: 'new field' })).toBe(true);
    f.viewer.send({ action: 'click', x: 0.5, y: 0.5 });
    f.viewer.keyboard({ action: 'key', key: 'Backspace' });
    f.result();
    f.result();
    f.result();
    f.result();
    f.result();
    expect(f.connection.control.mock.calls.map(([action]) => action.action)).toEqual([
        'type',
        'click',
        'type',
        'click',
        'key',
    ]);
    f.viewer.rendered('blob:fixture');
    expect(f.connection.acknowledge.mock.calls).toEqual([[1], [2]]);
    f.viewer.close();
});

it('requires fresh pointer support while preserving legacy click', async () => {
    const f = fixture();
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    expect(f.viewer.pointer({ action: 'pointer', phase: 'move', x: 0.5, y: 0.5 })).toBe(false);
    f.viewer.send({ action: 'click', x: 0.5, y: 0.5 });
    expect(f.connection.control.mock.calls.map(([action]) => action.action)).toEqual(['click']);
    f.viewer.close();
});
it('bounds pointer moves while preserving boundaries, keys and independent acknowledgements', async () => {
    const f = fixture(true, true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.viewer.pointer({ action: 'pointer', phase: 'down', x: 0.1, y: 0.2, button: 'left' });
    f.viewer.pointer({ action: 'pointer', phase: 'move', x: 0.3, y: 0.4 });
    f.viewer.pointer({ action: 'pointer', phase: 'move', x: 0.7, y: 0.8 });
    f.viewer.pointer({ action: 'pointer', phase: 'up', x: 0.7, y: 0.8, button: 'left' });
    f.viewer.keyboard({ action: 'type', text: 'ordered' });
    f.handlers().onFrame({ ...frame, sequence: 2 });
    f.viewer.rendered('blob:fixture');
    expect(f.connection.acknowledge.mock.calls).toEqual([[1], [2]]);
    f.result();
    f.result();
    f.result();
    f.result();
    expect(
        f.connection.control.mock.calls.map(([action]) =>
            action.action === 'pointer' ? [action.phase, 'x' in action ? action.x : null] : action.action
        )
    ).toEqual([['down', 0.1], ['move', 0.7], ['up', 0.7], 'type']);
    f.viewer.close();
});
it('cancels a blocked gesture without replaying queued moves into a new gesture', async () => {
    const f = fixture(false, true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.viewer.pointer({ action: 'pointer', phase: 'down', x: 0.1, y: 0.2, button: 'left' });
    f.viewer.pointer({ action: 'pointer', phase: 'move', x: 0.9, y: 0.9 });
    f.viewer.pointer({ action: 'pointer', phase: 'cancel' });
    expect(f.connection.control.mock.calls.map(([action]) => action.action === 'pointer' && action.phase)).toEqual([
        'down',
        'cancel',
    ]);
    f.result();
    f.result();
    expect(f.viewer.pointer({ action: 'pointer', phase: 'down', x: 0.2, y: 0.3, button: 'right', clickCount: 2 })).toBe(
        true
    );
    f.viewer.pointer({ action: 'pointer', phase: 'up', x: 0.2, y: 0.3, button: 'right', clickCount: 2 });
    f.result();
    f.result();
    expect(f.connection.control.mock.calls.map(([action]) => action.action === 'pointer' && action.phase)).toEqual([
        'down',
        'cancel',
        'down',
        'up',
    ]);
    f.viewer.close();
});
it('coalesces adjacent wheel axes without crossing keyboard ordering', async () => {
    const f = fixture(true, true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.viewer.keyboard({ action: 'type', text: 'first' });
    f.viewer.pointer({ action: 'wheel', x: 0.5, y: 0.5, deltaX: 30, deltaY: 50 });
    f.viewer.pointer({ action: 'wheel', x: 0.5, y: 0.5, deltaX: 70, deltaY: -20 });
    f.viewer.keyboard({ action: 'key', key: 'Enter' });
    f.result();
    f.result();
    f.result();
    expect(
        f.connection.control.mock.calls.map(([action]) =>
            action.action === 'wheel' ? [action.deltaX, action.deltaY] : action.action
        )
    ).toEqual(['type', [100, 30], 'key']);
    f.viewer.close();
});

it('keeps cancellation active for a second gesture while its release is blocked', async () => {
    const f = fixture(false, true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.viewer.pointer({ action: 'pointer', phase: 'down', x: 0.1, y: 0.1, button: 'left' });
    f.viewer.pointer({ action: 'pointer', phase: 'up', x: 0.1, y: 0.1, button: 'left' });
    f.viewer.pointer({ action: 'pointer', phase: 'down', x: 0.2, y: 0.2, button: 'left' });
    f.viewer.pointer({ action: 'pointer', phase: 'up', x: 0.2, y: 0.2, button: 'left' });
    f.result();
    f.result();
    f.result();
    expect(f.connection.control.mock.calls.map(([action]) => action.action === 'pointer' && action.phase)).toEqual([
        'down',
        'up',
        'down',
        'up',
    ]);
    f.viewer.pointer({ action: 'pointer', phase: 'cancel' });
    expect(f.connection.control.mock.calls.at(-1)?.[0]).toMatchObject({ action: 'pointer', phase: 'cancel' });
    f.result();
    f.result();
    expect(f.viewer.pointer({ action: 'pointer', phase: 'down', x: 0.3, y: 0.3, button: 'left' })).toBe(true);
    f.viewer.close();
});

it.each([
    [5, 5],
    [35, 33],
])('preserves %i delayed fallback clicks up to %i without keyboard or pointer support', async (count, accepted) => {
    const f = fixture();
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    for (let i = 1; i <= count; i++) f.viewer.send({ action: 'click', x: i / 40, y: 0.5 });
    expect(f.connection.control).toHaveBeenCalledTimes(1);
    for (let i = 0; i < accepted; i++) f.result();
    expect(f.connection.control.mock.calls.map(([action]) => action)).toEqual(
        Array.from({ length: accepted }, (_, i) => expect.objectContaining({ action: 'click', x: (i + 1) / 40 }))
    );
    f.viewer.close();
});

it.each(['navigation', 'viewport', 'refusal', 'detach', 'generation'] as const)(
    'drops delayed marker-absent stream clicks on %s',
    async reason => {
        const f = fixture();
        f.viewer.send({ action: 'open', url: frame.url });
        await Promise.resolve();
        f.frame();
        f.viewer.rendered('blob:fixture');
        f.viewer.send({ action: 'click', x: 0.1, y: 0.5 });
        f.viewer.send({ action: 'click', x: 0.2, y: 0.5 });
        if (reason === 'navigation') {
            f.viewer.send({ action: 'open', url: 'http://fixture/next' });
            f.viewer.send({ action: 'click', x: 0.3, y: 0.5 });
        }
        if (reason === 'viewport') f.viewer.resize({ width: 650, height: 600 });
        if (reason === 'refusal')
            f.handlers().onControlResult?.({
                type: 'control-result',
                version: 1,
                id: 1,
                status: 'conflict',
            });
        if (reason === 'detach') f.viewer.detach();
        if (reason === 'generation') Object.assign(f.transport, { hostedBrowserGeneration: 1 });
        f.result();
        expect(f.connection.control.mock.calls.filter(([action]) => action.action === 'click')).toHaveLength(1);
        f.viewer.close();
    }
);

it('uses at most four in-flight phases only with fresh window support', async () => {
    const f = fixture(true, true, true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    for (let i = 0; i < 3; i++) {
        f.viewer.pointer({ action: 'pointer', phase: 'down', button: 'left', x: 0.1, y: 0.2 });
        f.viewer.pointer({ action: 'pointer', phase: 'up', button: 'left', x: 0.1, y: 0.2 });
    }
    expect(f.connection.control).toHaveBeenCalledTimes(4);
    f.result();
    expect(f.connection.control).toHaveBeenCalledTimes(5);
    f.viewer.close();
});

it('discards a refused window and drains old results before accepting fresh input', async () => {
    const f = fixture(true, true, true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    const down = { action: 'pointer', phase: 'down', button: 'left', x: 0.1, y: 0.2 } as const;
    const up = { ...down, phase: 'up' } as const;
    f.viewer.pointer(down);
    f.viewer.pointer(up);
    f.viewer.pointer(down);
    f.viewer.pointer(up);
    f.viewer.pointer(down);
    f.handlers().onControlResult?.({ type: 'control-result', version: 1, id: 1, status: 'conflict', inputEpoch: 1 });
    expect(f.viewer.pointer(down)).toBe(false);
    expect(f.connection.control).toHaveBeenCalledTimes(5);
    f.handlers().onControlResult?.({ type: 'control-result', version: 1, id: 5, status: 'ok', inputEpoch: 2 });
    for (const id of [2, 3, 4])
        f.handlers().onControlResult?.({
            type: 'control-result',
            version: 1,
            id,
            status: 'conflict',
            inputEpoch: 1,
        });
    expect(f.connection.control).toHaveBeenCalledTimes(5);
    expect(f.viewer.pointer(down)).toBe(true);
    expect(f.connection.control.mock.calls.at(-1)).toEqual([expect.objectContaining({ phase: 'down' }), 0, 2]);
    f.viewer.close();
});

it('resets a failed attachment window on explicit reopen', async () => {
    const f = fixture(true, true, true);
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.viewer.send({ action: 'reload' });
    f.handlers().onError(new Error('Disconnected'));
    f.viewer.send({ action: 'open', url: frame.url });
    await Promise.resolve();
    f.frame();
    f.viewer.rendered('blob:fixture');
    f.connection.control.mockClear();
    for (let i = 0; i < 3; i++) {
        expect(f.viewer.pointer({ action: 'pointer', phase: 'down', button: 'left', x: 0.1, y: 0.2 })).toBe(true);
        f.viewer.pointer({ action: 'pointer', phase: 'up', button: 'left', x: 0.1, y: 0.2 });
    }
    expect(f.connection.control).toHaveBeenCalledTimes(4);
    f.result();
    expect(f.connection.control).toHaveBeenCalledTimes(5);
    f.viewer.close();
});

it('attaches an exact hosted target without opening or contaminating the manual session cache', () => {
    const f = fixture(false, false, false, { sessionId: 'agent-session', tabId: 'agent-tab', url: frame.url });
    expect(f.attach.mock.calls[0].slice(0, 2)).toEqual(['prj_fixture', 'agent-session']);
    expect(f.request).not.toHaveBeenCalled();
    f.frame();
    f.viewer.detach();
    expect(f.request).not.toHaveBeenCalled();
    const manual = createHostedStreamViewer(f.transport, 'prj_fixture', '0|fixture', f.show, f.fail);
    expect(f.attach).toHaveBeenCalledTimes(1);
    manual.detach();
});

it('creates and selects a scoped manual session without legacy open', async () => {
    const place = { folderId: 'folder', workspaceId: 'worktree' };
    const f = fixture(false, false, false, undefined, place);
    const select = vi.fn(async () => ({ generation: 'selection' }));
    const create = vi.fn(async (_project: string, request: { sessionId: string; url: string; place: unknown }) => ({
        sessionId: request.sessionId,
        tabId: 'manual-tab',
        url: request.url,
    }));
    Object.assign(f.transport, {
        capabilities: { hostedBrowserTargets: true },
        openHostedBrowserTarget: create,
        selectHostedBrowserTarget: select,
    });
    f.viewer.send({ action: 'open', url: frame.url });
    await vi.waitFor(() => expect(f.attach).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0][1]).toMatchObject({ url: frame.url, place });
    expect(select).toHaveBeenCalledWith(
        'prj_fixture',
        { sessionId: create.mock.calls[0][1].sessionId, tabId: 'manual-tab', place },
        expect.any(AbortSignal)
    );
    expect(f.request).not.toHaveBeenCalled();
    f.viewer.detach();
});
