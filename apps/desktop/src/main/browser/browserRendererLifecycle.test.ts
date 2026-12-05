import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

import { attachBrowserRendererLifecycle } from './browserRendererLifecycle';

it('preserves the page across in-place and subframe navigation but hides it on renderer replacement', () => {
    const contents = new EventEmitter();
    const hide = vi.fn();
    attachBrowserRendererLifecycle(contents as never, { hide });
    contents.emit('did-start-navigation', {}, 'app://clowdy/#modal', true, true);
    contents.emit('did-start-navigation', {}, 'app://clowdy/frame', false, false);
    expect(hide).not.toHaveBeenCalled();
    contents.emit('did-start-navigation', {}, 'app://clowdy/', false, true);
    expect(hide).toHaveBeenCalledOnce();
    contents.emit('render-process-gone');
    expect(hide).toHaveBeenCalledTimes(2);
});
