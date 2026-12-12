// Run with the Electron screenshot harness against /?fixtures=static, passing this file to --eval.
(async () => {
    const until = async (read, label) => {
        for (let attempt = 0; attempt < 150; attempt++) {
            const value = read();
            if (value) return value;
            await new Promise(resolve => setTimeout(resolve, 20));
        }

        throw new Error(`Timed out waiting for ${label}`);
    };

    const root = window.__clowdy.root;
    const project = await until(() => root.selectedProject?.status === 'ready' && root.selectedProject, 'the space');
    const snapshot = await project.transport.getProjectSnapshot(project.id);
    const sample = snapshot.chats.find(chat => chat.archivedAt && !chat.parentChatId);
    const now = Date.now();
    const count = 3000;
    const lastRoot = `archive-fixture-${count - 1}`;
    const child = 'archive-fixture-thread';
    snapshot.chats.push(
        ...Array.from({ length: count }, (_, index) => ({
            ...sample,
            id: `archive-fixture-${index}`,
            title: `Archived fixture ${index}`,
            archivedAt: now - index * 720_000,
        })),
        { ...sample, id: child, title: 'Needle in a nested archive', parentChatId: lastRoot, archivedAt: now - 3e9 }
    );
    project.applySnapshot(snapshot);

    document.querySelector('button[aria-label="Space menu"]').click();
    const archiveAction = await until(
        () => document.querySelector('[role="menuitem"][data-key="archive"]'),
        'the archive action'
    );
    const started = performance.now();
    archiveAction.click();
    const list = await until(() => document.querySelector('[aria-label="Archived chats"]'), 'the archive');
    const row = id => list.querySelector(`[role="row"][data-key="${id}"]`);
    const first = await until(() => row('archive-fixture-0'), 'the first row');
    const openMs = Math.round(performance.now() - started);
    const rowsInDom = () => list.querySelectorAll('[role="row"][data-key]').length;
    const initialRows = rowsInDom();
    if (initialRows > 100 || row(lastRoot) || list.scrollHeight < 90_000) {
        throw new Error('The archive did not render a small window over the full list');
    }

    const field = document.querySelector('input[aria-label="Search archived chats"]');
    await until(() => document.activeElement === field, 'the archive search to receive focus');
    first.focus();
    // The hidden Electron window updates activeElement without dispatching focusin.
    if (!document.hasFocus()) {
        first.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: field }));
    }
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    await until(() => document.activeElement === row(lastRoot), 'keyboard focus on the last archived chat');
    await until(() => row(`archive-fixture-${count - 2}`), 'the rows near the end');
    if (list.scrollTop < 90_000 || rowsInDom() > 100 || row(child)) {
        throw new Error('The end of the virtual list did not scroll into view with the thread collapsed');
    }

    const press = target => {
        const pointer = { bubbles: true, button: 0, pointerType: 'mouse', isPrimary: true };
        target.dispatchEvent(new PointerEvent('pointerdown', pointer));
        target.dispatchEvent(new MouseEvent('mousedown', pointer));
        target.dispatchEvent(new PointerEvent('pointerup', pointer));
        target.dispatchEvent(new MouseEvent('mouseup', pointer));
        target.click();
    };
    press(row(lastRoot).querySelector('button[aria-expanded="false"]'));
    await until(() => row(child), 'the expanded thread');
    press(row(lastRoot).querySelector('button[aria-expanded="true"]'));
    await until(() => !row(child), 'the collapsed thread');

    const setQuery = text => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, text);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    };
    field.focus();
    setQuery('needle in a nested archive');
    const found = await until(() => row(child), 'the search result from the end of the archive');
    press(found.querySelector('button[aria-label^="Actions of"]'));
    await until(() => document.querySelector('[role="menuitem"][data-key="unarchive"]'), 'the result actions');

    return { archiveCount: count + 1, initialRows, openMs, endNavigation: true, threadSearch: true, actions: true };
})();
