// @vitest-environment happy-dom
import { FileManager } from '@clowdy/file-manager';
import { MemoryFileSystem } from '@clowdy/file-manager/memory';
import { FileManagerView } from '@clowdy/file-manager/react';
import { observable, runInAction } from 'mobx';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// happy-dom has no layout: the tree measures its host to know how many rows to draw, so it is told a size. The view measures its own box too, and a test can take the width away.
const box = vi.hoisted(() => ({ width: 600, treeWidth: 240, height: 320 }));

vi.mock('use-resize-observer', () => ({
    default: () => ({ ref: () => undefined, width: box.treeWidth, height: box.height }),
}));

vi.mock('../../../../components/src/SplitView/useBoxWidth', () => ({
    useBoxWidth: () => [() => undefined, box.width],
}));

let container: HTMLDivElement;
let root: Root;
let manager: FileManager;

const draw = (props: Partial<ComponentProps<typeof FileManagerView>> = {}) =>
    act(() =>
        root.render(
            <>
                <div id="foreign" draggable="true" />
                <FileManagerView manager={manager} {...props} />
            </>
        )
    );

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
    });

/** A drag event with a data transfer that records what the handlers set on it, as the browser's own would. */
function dragEvent(type: string, types: string[]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const dataTransfer = {
        types,
        files: [],
        items: [],
        dropEffect: 'none',
        effectAllowed: 'uninitialized',
        getData: () => '',
        setData: () => undefined,
        setDragImage: () => undefined,
    };

    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });

    return { event, dataTransfer };
}

beforeEach(async () => {
    box.width = 600;
    box.treeWidth = 240;
    box.height = 320;
    manager = new FileManager({ provider: new MemoryFileSystem({ 'a.ts': '', 'b.ts': '' }) });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await manager.start();
    draw();
    await settle();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    manager.dispose();
});

describe('the layout of the view', () => {
    it('builds the editor and the tree once its box has a width, not before: a group built in an unsized box leaves the tree at its narrowest', async () => {
        act(() => root.unmount());
        root = createRoot(container);
        box.width = 0;
        draw();
        await settle();

        expect(container.querySelector('[role="treeitem"]')).toBeNull();
        expect(container.querySelector('[aria-label="Resize the file tree"]')).toBeNull();

        // The view is memoized: a changed prop is what makes it measure again, as the observer's own update would.
        box.width = 600;
        draw({ className: 'measured' });
        await settle();

        expect(container.querySelectorAll('[role="treeitem"]').length).toBe(2);
        expect(container.querySelector('[aria-label="Resize the file tree"]')).not.toBeNull();
    });
});

describe('the rows of the tree', () => {
    it("are drawn once the tree's host has a height, not before: a list built with none could be asked to scroll to a row and end up out of step with its element", async () => {
        act(() => root.unmount());
        root = createRoot(container);
        box.height = 0;
        draw();
        await settle();

        expect(container.querySelector('[aria-label="Resize the file tree"]')).not.toBeNull();
        expect(container.querySelector('[role="treeitem"]')).toBeNull();

        // The view and the tree are memoized: a changed prop is what makes them measure again, as the observer's own update would.
        box.height = 320;
        draw({ className: 'measured', menuItems: () => [] });
        await settle();

        expect(container.querySelectorAll('[role="treeitem"]').length).toBe(2);
    });
});

describe('the empty text of the tree', () => {
    it('is shown while the folder holds nothing, and not while it holds a file', async () => {
        draw({ emptyText: 'No files yet' });
        await settle();

        expect(container.textContent).not.toContain('No files yet');

        manager.dispose();
        manager = new FileManager({ provider: new MemoryFileSystem({}) });
        await manager.start();
        draw({ emptyText: 'No files yet' });
        await settle();

        expect(container.querySelectorAll('[role="treeitem"]').length).toBe(0);
        expect(container.textContent).toContain('No files yet');
    });
});

describe("the file tree's drag and drop", () => {
    it('is on the tree, which has its rows to drag', () => {
        expect(container.querySelectorAll('[role="treeitem"]').length).toBe(2);
        expect(container.querySelector('[role="treeitem"] [draggable="true"]')).not.toBeNull();
    });

    it("leaves a drag that starts outside the tree alone: the window's other screens (the task board) drag natively", () => {
        const foreign = container.querySelector('#foreign')!;
        const start = dragEvent('dragstart', ['application/x-clowdy-task']);

        foreign.addEventListener('dragover', event => {
            (event as unknown as { dataTransfer: { dropEffect: string } }).dataTransfer.dropEffect = 'move';
        });
        foreign.dispatchEvent(start.event);

        expect(start.event.defaultPrevented).toBe(false);

        const over = dragEvent('dragover', ['application/x-clowdy-task']);

        foreign.dispatchEvent(over.event);

        expect(over.dataTransfer.dropEffect).toBe('move');
    });
});

describe('the button that shows and hides the file tree', () => {
    const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="File tree"]')];
    const press = (target: HTMLElement) =>
        act(async () => {
            target.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            target.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            target.click();
        });

    it('is not there when the host gives no way to toggle the tree', () => {
        expect(buttons()).toHaveLength(0);
    });

    it('previews the tree without adding a resize handle and keeps it open while the pointer enters the tree', async () => {
        const onSidebarToggle = vi.fn();
        await manager.open('a.ts');
        draw({ onSidebarToggle, sidebarOpen: false });
        await settle();

        const button = buttons()[0]!;
        const pointer = (target: Element, type: string, relatedTarget?: Element) =>
            act(() =>
                target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', relatedTarget }))
            );

        pointer(button, 'pointerover');
        await settle();
        const tree = container.querySelector('aside')!;
        expect(tree).not.toBeNull();
        expect(container.querySelector('[aria-label="Resize the file tree"]')).toBeNull();

        pointer(button, 'pointerout', tree);
        pointer(tree, 'pointerover', button);
        await act(async () => new Promise(resolve => setTimeout(resolve, 220)));
        expect(container.querySelector('aside')).toBe(tree);

        pointer(tree, 'pointerout', container);
        await act(async () => new Promise(resolve => setTimeout(resolve, 220)));
        expect(container.querySelector('aside')).toBeNull();
        expect(onSidebarToggle).not.toHaveBeenCalled();
    });

    it('keeps the tree toggle by the close action and reflects whether the tree is shown', async () => {
        const onSidebarToggle = vi.fn();

        await manager.open('a.ts');
        draw({ onSidebarToggle });
        await settle();

        expect(buttons()).toHaveLength(1);
        expect(buttons()[0]!.getAttribute('aria-pressed')).toBe('true');
        expect(buttons()[0]!.closest('aside')).not.toBeNull();

        await press(buttons()[0]!);

        expect(onSidebarToggle).toHaveBeenCalledTimes(1);

        draw({ onSidebarToggle, sidebarOpen: false });
        await settle();

        expect(buttons()).toHaveLength(1);
        expect(buttons()[0]!.getAttribute('aria-pressed')).toBe('false');
        expect(buttons()[0]!.closest('aside')).toBeNull();
        expect(container.querySelector('[role="tree"]')).toBeNull();
    });
});

describe('the tree while no file is open', () => {
    const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="File tree"]')];

    it("is shown whatever the host asks for, with no button to hide it, since a hidden tree leaves nothing in the panel; the host's choice applies again once a file is open", async () => {
        const onSidebarToggle = vi.fn();

        draw({ onSidebarToggle, sidebarOpen: false });
        await settle();

        expect(container.querySelector('aside')).not.toBeNull();
        expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(2);
        expect(buttons()).toHaveLength(0);

        await act(async () => void (await manager.open('a.ts')));
        await settle();

        expect(container.querySelector('aside')).toBeNull();
        expect(buttons()).toHaveLength(1);
        expect(buttons()[0]!.getAttribute('aria-pressed')).toBe('false');

        // The last tab closed: the tree is back and the button is gone, and the host was asked for nothing.
        act(() => manager.close('a.ts'));
        await settle();

        expect(container.querySelector('aside')).not.toBeNull();
        expect(buttons()).toHaveLength(0);
        expect(onSidebarToggle).not.toHaveBeenCalled();
    });

    it('is shown with its button as the host chose while a file is open', async () => {
        await manager.open('a.ts');
        draw({ onSidebarToggle: () => undefined, sidebarOpen: true });
        await settle();

        expect(container.querySelector('aside')).not.toBeNull();
        expect(buttons()).toHaveLength(1);
    });
});

describe('the menu of a row', () => {
    const press = (target: HTMLElement) =>
        act(async () => {
            target.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            target.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            target.click();
        });
    const rightClick = (target: HTMLElement) =>
        act(async () => {
            target.dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })
            );
        });
    const menuItems = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const menuItem = (text: string) => menuItems().find(item => item.textContent === text);

    it('offers the hidden-files preference only in the empty root area', async () => {
        const onToggleHidden = vi.fn();
        draw({ onToggleHidden });
        await settle();

        await rightClick(container.querySelector<HTMLElement>('[role="tree"]')!);
        expect(menuItem('Show hidden files')).toBeDefined();
        await press(menuItem('Show hidden files')!);
        expect(onToggleHidden).toHaveBeenCalledOnce();

        await rightClick(container.querySelector<HTMLElement>('[role="treeitem"] [draggable="true"]')!);
        expect(menuItem('Show hidden files')).toBeUndefined();
    });

    it('draws the items a host adds, and one that has children as a submenu, whose child runs and shuts the menu', async () => {
        const open = vi.fn();
        const copy = vi.fn();
        const parent = vi.fn();

        draw({
            menuItems: targets =>
                targets.length === 1
                    ? [
                          {
                              id: 'open-in',
                              label: 'Open in…',
                              onAction: parent,
                              children: [{ id: 'editor', label: 'Open in Cursor', onAction: open }],
                          },
                          { id: 'copy-path', label: 'Copy path', onAction: copy },
                      ]
                    : [],
        });
        await settle();
        await rightClick(container.querySelector<HTMLElement>('[role="treeitem"] [draggable="true"]')!);

        // The host's items are after the explorer's own; the one with children is a row that opens a menu, with no child shown yet.
        expect(menuItem('Open in…')?.getAttribute('aria-haspopup')).toBe('menu');
        expect(menuItem('Copy path')).not.toBeUndefined();
        expect(menuItem('Open in Cursor')).toBeUndefined();

        await press(menuItem('Open in…')!);

        expect(menuItem('Open in Cursor')).not.toBeUndefined();

        await press(menuItem('Open in Cursor')!);

        expect(open).toHaveBeenCalledOnce();
        expect(parent).not.toHaveBeenCalled();
        expect(copy).not.toHaveBeenCalled();
        expect(menuItems()).toHaveLength(0);
    });

    it('runs a flat item of the host as before', async () => {
        const copy = vi.fn();

        draw({ menuItems: () => [{ id: 'copy-path', label: 'Copy path', onAction: copy }] });
        await settle();
        await rightClick(container.querySelector<HTMLElement>('[role="treeitem"] [draggable="true"]')!);
        await press(menuItem('Copy path')!);

        expect(copy).toHaveBeenCalledOnce();
        expect(menuItems()).toHaveLength(0);
    });

    it('puts a prioritized host item first and leaves the other host items after the explorer actions', async () => {
        const first = vi.fn();
        draw({
            menuItems: () => [
                { id: 'copy-path', label: 'Copy path', onAction: vi.fn() },
                { id: 'first', label: 'First action', placement: 'first', onAction: first },
            ],
        });
        await settle();
        await rightClick(container.querySelector<HTMLElement>('[role="treeitem"] [draggable="true"]')!);

        const labels = menuItems().map(item => item.textContent);
        expect(labels[0]).toBe('First action');
        expect(labels[1]).toContain('Rename');
        expect(labels.indexOf('Copy path')).toBeGreaterThan(1);
        await press(menuItem('First action')!);
        expect(first).toHaveBeenCalledOnce();
    });
});

describe('the menu of a file tab', () => {
    const click = (target: HTMLElement) => act(async () => target.click());
    const tab = (name: string) =>
        [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find(item => item.textContent === name)!;
    const rightClick = (name: string) =>
        act(async () => {
            tab(name).dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })
            );
        });
    const menuItems = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const menuItem = (text: string) => menuItems().find(item => item.textContent === text)!;
    const paths = () => manager.tabs.documents.map(document => document.path);

    beforeEach(async () => {
        await act(async () => {
            await manager.open('a.ts');
            await manager.open('b.ts');
        });
        await settle();
    });

    it("has the host's items for the file and the tab's own, with nothing that changes the file", async () => {
        const add = vi.fn();
        const items = vi.fn((_targets: readonly { path: string; kind: string }[]) => [
            { id: 'copy-path', label: 'Copy path', onAction: vi.fn() },
            { id: 'add', label: 'Add to chat', placement: 'first' as const, onAction: add },
        ]);

        draw({ menuItems: items });
        await settle();
        items.mockClear();
        await rightClick('a.ts');

        expect(menuItems().map(item => item.textContent)).toEqual([
            'Add to chat',
            'Copy path',
            'Show in file tree',
            'Close',
            'Close others',
            'Close all',
        ]);
        expect(items).toHaveBeenCalledWith([{ path: 'a.ts', kind: 'file' }]);
        // Opening the menu of a tab does not choose the tab.
        expect(manager.tabs.activePath).toBe('b.ts');

        await click(menuItem('Add to chat'));
        expect(add).toHaveBeenCalledOnce();
        expect(menuItems()).toHaveLength(0);
    });

    it('closes the tab, the others, or all of them', async () => {
        await act(async () => void (await manager.open('b.ts')));
        await rightClick('a.ts');
        await click(menuItem('Close others'));
        expect(paths()).toEqual(['a.ts']);
        expect(manager.tabs.activePath).toBe('a.ts');

        await rightClick('a.ts');
        expect(menuItem('Close others').getAttribute('aria-disabled')).toBe('true');
        await click(menuItem('Close'));
        expect(paths()).toEqual([]);

        await act(async () => {
            await manager.open('a.ts');
            await manager.open('b.ts');
        });
        await settle();
        await rightClick('b.ts');
        await click(menuItem('Close all'));
        expect(paths()).toEqual([]);
    });

    it('asks about unsaved edits, and a cancelled question leaves that tab and the ones after it open', async () => {
        const first = manager.tabs.get('a.ts')!;

        act(() => first.setState(first.state!.update({ changes: { from: 0, insert: 'edit' } }).state));
        expect(first.dirty).toBe(true);

        await rightClick('b.ts');
        await click(menuItem('Close all'));
        await settle();

        const cancel = [...document.body.querySelectorAll<HTMLElement>('button')].find(
            button => button.textContent === 'Cancel'
        )!;

        expect(cancel).toBeDefined();
        await click(cancel);
        await act(async () => new Promise(resolve => setTimeout(resolve, 400)));
        expect(paths()).toEqual(['a.ts', 'b.ts']);
    });

    it('shows the file in a hidden tree: the host is asked for the tree, the filter goes and the row is selected', async () => {
        const onSidebarToggle = vi.fn();

        await act(async () => void (await manager.filter('b.')));
        draw({ sidebarOpen: false, onSidebarToggle });
        await settle();
        await rightClick('a.ts');
        await click(menuItem('Show in file tree'));
        expect(onSidebarToggle).toHaveBeenCalledOnce();

        draw({ sidebarOpen: true, onSidebarToggle });
        await settle();
        expect(manager.filterQuery).toBe('');
        expect(manager.front).toBe('tree');
        expect(container.querySelector('[role="treeitem"][aria-selected="true"]')?.textContent).toBe('a.ts');
    });

    it('gives a hidden file a row when it is asked for', async () => {
        manager.dispose();
        manager = new FileManager({
            provider: new MemoryFileSystem({ '.config/deep/x.json': '{}', 'a.ts': '' }),
            hidden: ['**/.*'],
        });
        await manager.start();
        await manager.open('.config/deep/x.json');
        draw();
        await settle();
        expect(container.querySelector('[role="tree"]')!.textContent).not.toContain('x.json');

        await rightClick('x.json');
        await click(menuItem('Show in file tree'));
        await settle();
        expect(container.querySelector('[role="treeitem"][aria-selected="true"]')?.textContent).toBe('x.json');
    });

    it('keeps the neighbors of a file inside a hidden folder that is shown', async () => {
        manager.dispose();
        manager = new FileManager({
            provider: new MemoryFileSystem({ '.github/a.yml': '', '.github/b.yml': '' }),
            hidden: ['**/.*'],
        });
        await manager.start();
        manager.tree.revealPath('.github');
        await manager.open('.github/a.yml');
        await manager.showInTree('.github/a.yml');

        expect(manager.tree.revealedPath).toBe('.github');
        expect(manager.tree.isVisible('.github/b.yml')).toBe(true);
    });

    it('brings the tree to the front in one column, and leaves the choice for two columns alone', async () => {
        const onSidebarToggle = vi.fn();

        box.width = 300;
        draw({ sidebarOpen: false, onSidebarToggle });
        await settle();
        await rightClick('a.ts');
        await click(menuItem('Show in file tree'));
        await settle();

        expect(manager.front).toBe('tree');
        expect(onSidebarToggle).not.toHaveBeenCalled();
    });

    it('closes no tab for a key pressed in the menu, and still does for one pressed in the view', async () => {
        const press = (target: Element) =>
            act(async () => {
                target.dispatchEvent(
                    new KeyboardEvent('keydown', { code: 'KeyW', altKey: true, bubbles: true, cancelable: true })
                );
            });

        await rightClick('a.ts');
        await press(menuItem('Close'));
        expect(paths()).toEqual(['a.ts', 'b.ts']);

        await press(tab('b.ts'));
        expect(paths()).toEqual(['a.ts']);
    });

    it('can only close a tab whose file is gone', async () => {
        act(() => runInAction(() => (manager.tabs.get('a.ts')!.deleted = true)));
        draw({ menuItems: () => [{ id: 'copy-path', label: 'Copy path', onAction: vi.fn() }] });
        await settle();
        await rightClick('a.ts');

        expect(menuItems().map(item => item.textContent)).toEqual(['Close', 'Close others', 'Close all']);
    });
});

describe('the filter in the header of the file tree', () => {
    const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Filter files"]')!;

    function type(value: string) {
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
            field().dispatchEvent(new Event('input', { bubbles: true }));
        });
    }

    it('is the sidebar header alongside the tree toggle', async () => {
        await manager.open('a.ts');
        draw({ onSidebarToggle: () => undefined });
        await settle();

        const toggle = container.querySelector('button[aria-label="File tree"]')!;

        expect(field().closest('aside')).not.toBeNull();
        expect(field().placeholder).toBe('Filter files');
        expect(toggle.closest('aside')).toBe(field().closest('aside'));
        expect(container.querySelector('aside [role="tablist"]')).toBeNull();
    });

    it('filters the tree by name as it is typed, and shows the whole tree again when it is emptied', async () => {
        type('a.');
        await settle();

        expect(manager.filterQuery).toBe('a.');
        expect([...container.querySelectorAll('[role="treeitem"]')].map(row => row.textContent)).toEqual(['a.ts']);

        type('');
        await settle();

        expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(2);
    });

    it('opens the first file it shows on Enter', async () => {
        type('b.t');
        await settle();
        act(
            () =>
                void field().dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
                )
        );
        await settle();

        expect(manager.tabs.active?.path).toBe('b.ts');
    });
});

describe('a part of the tree, drawn by rules of its own', () => {
    const scope = {
        roots: [{ id: 'documents', label: 'Documents', root: '.clowdy/docs' }],
        include: (path: string, kind: string) => kind === 'directory' || /\.md$/i.test(path),
        fileName: (name: string) => (/\.md$/i.test(name) ? name : `${name}.md`),
    };
    const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Filter documents"]')!;
    const rows = () => [...container.querySelectorAll('[role="treeitem"]')].map(row => row.textContent);

    function type(value: string) {
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
            field().dispatchEvent(new Event('input', { bubbles: true }));
        });
    }

    beforeEach(async () => {
        manager.dispose();
        manager = new FileManager({
            provider: new MemoryFileSystem({
                '.clowdy/docs/a.md': '# A',
                '.clowdy/docs/plans/b.md': '# B',
                '.clowdy/docs/x.png': '',
                'src/a.ts': '',
            }),
            hidden: ['**/.*'],
        });
        await manager.start();
        draw({ scope, filterPlaceholder: 'Filter documents', emptyText: 'No documents yet' });
        await settle();
    });

    it('shows the documents below its root, a folder first, and leaves out the rest, though the folder it is in is a hidden one', () => {
        expect(rows()).toEqual(['plans', 'a.md']);
        expect(field().placeholder).toBe('Filter documents');
    });

    it("filters its own rows by name, the folders below its root included, and opens the first on Enter in the manager's tabs", async () => {
        type('b');
        await settle();

        // The document is inside a folder that was never opened: the scope listed it whole.
        expect(rows()).toEqual(['plans', 'b.md']);

        type('a.m');
        await settle();
        act(
            () =>
                void field().dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
                )
        );
        await settle();

        expect(manager.tabs.active?.path).toBe('.clowdy/docs/a.md');
    });

    it('says what it holds while it holds nothing, and the whole tree is not drawn in its place', async () => {
        manager.dispose();
        manager = new FileManager({ provider: new MemoryFileSystem({ 'src/a.ts': '' }), hidden: ['**/.*'] });
        await manager.start();
        draw({ scope: { ...scope }, emptyText: 'No documents yet' });
        await settle();

        expect(rows()).toEqual([]);
        expect(container.textContent).toContain('No documents yet');
    });

    it('shows the document that is open when the scope is switched on, the folder it is in opened', async () => {
        // The Files tree does not draw it, as the folder it is in is a hidden one; the tab is open all the same.
        draw({ scope: undefined });
        await settle();
        await manager.open('.clowdy/docs/plans/b.md');
        await settle();
        expect(rows()).toEqual(['src']);

        draw({ scope, filterPlaceholder: 'Filter documents', emptyText: 'No documents yet' });
        await settle();

        expect(rows()).toEqual(['plans', 'b.md', 'a.md']);
        expect(container.querySelector('[role="treeitem"][aria-selected="true"]')?.textContent).toBe('b.md');
    });

    it('completes the name of a renamed document, and checks the completed name', async () => {
        const tree = container.querySelector<HTMLElement>('[role="tree"]')!;
        const nameInput = () => container.querySelector<HTMLInputElement>('[role="treeitem"] input')!;
        const typeName = (value: string) => {
            act(() => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput(), value);
                nameInput().dispatchEvent(new Event('input', { bubbles: true }));
            });
        };
        const press = (key: string) =>
            act(
                () =>
                    void nameInput().dispatchEvent(
                        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
                    )
            );

        await manager.operations.createFile('.clowdy/docs', 'taken.md');
        await settle();

        act(
            () =>
                void [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')]
                    .find(row => row.textContent === 'a.md')!
                    .click()
        );
        act(
            () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }))
        );
        await settle();

        // `taken` is `taken.md` once completed, which is a name in the folder already.
        typeName('taken');
        press('Enter');
        await settle();
        expect(
            await manager.provider.list('.clowdy/docs', 1).then(entries => entries.map(entry => entry.path).sort())
        ).toEqual(['.clowdy/docs/a.md', '.clowdy/docs/plans', '.clowdy/docs/taken.md', '.clowdy/docs/x.png']);

        act(
            () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }))
        );
        await settle();
        typeName('idea');
        press('Enter');
        await settle();

        expect(
            await manager.provider.list('.clowdy/docs', 1).then(entries => entries.map(entry => entry.path).sort())
        ).toEqual(['.clowdy/docs/idea.md', '.clowdy/docs/plans', '.clowdy/docs/taken.md', '.clowdy/docs/x.png']);
    });

    it('does not say it is empty while the tree is still being listed', async () => {
        manager.dispose();

        const memory = new MemoryFileSystem({ 'src/a.ts': '' });
        let release = () => {};
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const provider = new Proxy(memory, {
            get(target, key) {
                if (key === 'list') {
                    return async (...args: Parameters<MemoryFileSystem['list']>) => {
                        await gate;

                        return target.list(...args);
                    };
                }

                const value: unknown = Reflect.get(target, key, target);

                return typeof value === 'function' ? value.bind(target) : value;
            },
        });

        manager = new FileManager({ provider, hidden: ['**/.*'] });

        const started = manager.start();

        draw({ scope: { ...scope }, emptyText: 'No documents yet' });
        await settle();
        expect(container.textContent).not.toContain('No documents yet');

        release();
        await started;
        await settle();
        expect(container.textContent).toContain('No documents yet');
    });

    it('is the tree as it was without a scope: the hidden folder is not in it', async () => {
        draw({ scope: undefined });
        await settle();

        expect(rows()).toEqual(['src']);
    });
});

describe('a scope with several roots, each under a gray label', () => {
    const BRIEFBACK = { id: 'briefback', label: 'Briefback', root: '.briefback' };
    const SPECS = { id: 'specs', label: 'Specs', root: 'specs' };
    const KIRO = { id: 'kiro', label: 'Kiro', root: '.kiro/specs' };
    const markdown = (path: string, kind: string) => kind === 'directory' || /\.md$/i.test(path);
    const FILES = {
        '.briefback/index.md': '# Index',
        '.briefback/config.json': '{}',
        '.briefback/acp/plan.md': '# Plan',
        '.briefback/acp/research/spec-formats.md': '# Formats',
        'specs/readme.md': '# Readme',
        'specs/001-a/spec.md': '# Spec',
        'specs/001-a/tasks.md': '# Tasks',
        '.kiro/specs/feat/deep/er/x.md': '# X',
        'src/a.ts': '',
    };
    const heading = (element: Element) =>
        element.hasAttribute('data-heading') ? `# ${element.textContent}` : element.textContent;
    /** The labels and the rows of the tree, top to bottom. */
    const layout = () => [...container.querySelectorAll('[data-heading], [role="treeitem"]')].map(heading);
    const labels = () => [...container.querySelectorAll('[data-heading]')].map(element => element.textContent);
    const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Filter documents"]')!;
    const treeHost = () => container.querySelector<HTMLElement>('[role="tree"]')!;

    function type(value: string) {
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
            field().dispatchEvent(new Event('input', { bubbles: true }));
        });
    }

    /** A scope whose list of roots is read from observable state, as the Docs tab's will be from the tree. */
    function scopeOf(roots: () => ReadonlyArray<typeof BRIEFBACK>) {
        return {
            get roots() {
                return roots();
            },
            include: markdown,
            fileName: (name: string) => (/\.md$/i.test(name) ? name : `${name}.md`),
        };
    }

    const props = (scope: ReturnType<typeof scopeOf>) => ({
        scope,
        filterPlaceholder: 'Filter documents',
        emptyText: 'No documents yet',
    });

    beforeEach(async () => {
        manager.dispose();
        manager = new FileManager({ provider: new MemoryFileSystem(FILES), hidden: ['**/.*'] });
        await manager.start();
    });

    it('draws each root that has a row under its label, in the order of the list, folders first, and leaves a root with none and the files the scope does not include out', async () => {
        draw(props(scopeOf(() => [BRIEFBACK, KIRO_EMPTY(), SPECS])));
        await settle();

        expect(layout()).toEqual(['# Briefback', 'acp', 'index.md', '# Specs', '001-a', 'readme.md']);
        expect(container.textContent).not.toContain('Empty');
    });

    it('is a gray label that cannot be selected or opened, and is not an item of the tree', async () => {
        draw(props(scopeOf(() => [BRIEFBACK, SPECS])));
        await settle();

        const label = container.querySelector<HTMLElement>('[data-heading]')!;

        expect(label.getAttribute('role')).toBe('presentation');
        expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(4);

        act(() => label.click());
        await settle();

        expect(container.querySelector('[role="treeitem"][aria-selected="true"]')).toBeNull();
        expect(manager.tabs.active).toBeNull();

        // A file below it is an item as before.
        act(
            () =>
                void [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')]
                    .find(row => row.textContent === 'index.md')!
                    .click()
        );
        await settle();

        expect(manager.tabs.active?.path).toBe('.briefback/index.md');
        expect(container.querySelector('[role="treeitem"][aria-selected="true"]')?.textContent).toBe('index.md');
    });

    it('can be arrowed onto, and does nothing for the keys that act on a row: it is not renamed, selected or opened', async () => {
        draw(props(scopeOf(() => [BRIEFBACK, SPECS])));
        await settle();

        const press = (key: string) =>
            act(
                () =>
                    void treeHost().dispatchEvent(
                        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
                    )
            );
        const selected = () =>
            [...container.querySelectorAll('[role="treeitem"][aria-selected="true"]')].map(row => row.textContent);

        // A row of the first folder is the one the keys are on; the key up goes to the label above it.
        act(
            () =>
                void [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')]
                    .find(row => row.textContent === 'acp')!
                    .click()
        );
        await settle();
        press('ArrowUp');

        for (const key of ['F2', 'Enter', ' ']) press(key);

        await settle();

        // Nothing happened to the label, and the folder is still the only one selected.
        expect(treeHost().querySelector('input')).toBeNull();
        expect(selected()).toEqual(['acp']);
        expect(manager.tabs.active).toBeNull();

        // The control of this test: the same key on the folder below the label does rename it.
        press('ArrowDown');
        press('F2');
        await settle();

        expect(treeHost().querySelector('input')).not.toBeNull();
    });

    it('filters across the roots by name, deep ones included, and keeps the label of each root that has a match and drops the others', async () => {
        draw(props(scopeOf(() => [BRIEFBACK, SPECS])));
        await settle();

        type('plan');
        await settle();
        expect(layout()).toEqual(['# Briefback', 'acp', 'plan.md']);

        type('tasks');
        await settle();
        expect(layout()).toEqual(['# Specs', '001-a', 'tasks.md']);

        type('spec');
        await settle();
        expect(layout()).toEqual(['# Briefback', 'acp', 'research', 'spec-formats.md', '# Specs', '001-a', 'spec.md']);

        type('nothing of the kind');
        await settle();
        expect(labels()).toEqual([]);
        expect(container.textContent).toContain('No matches');

        type('');
        await settle();
        expect(labels()).toEqual(['Briefback', 'Specs']);
    });

    it('opens the folders of a file below the second root when it is the open tab, and selects it', async () => {
        await manager.open('specs/001-a/tasks.md');
        draw(props(scopeOf(() => [BRIEFBACK, SPECS])));
        await settle();

        expect(layout()).toEqual([
            '# Briefback',
            'acp',
            'index.md',
            '# Specs',
            '001-a',
            'spec.md',
            'tasks.md',
            'readme.md',
        ]);
        expect(container.querySelector('[role="treeitem"][aria-selected="true"]')?.textContent).toBe('tasks.md');
    });

    it('draws a root that the list gains later, listed whole, and takes one away', async () => {
        const state = observable({ roots: [BRIEFBACK] });

        draw(props(scopeOf(() => state.roots)));
        await settle();
        expect(layout()).toEqual(['# Briefback', 'acp', 'index.md']);

        runInAction(() => {
            state.roots = [BRIEFBACK, KIRO];
        });
        await settle();

        // The root's own folders are below the first level of the tree's listing: the scope listed it whole when the list gained it.
        expect(layout()).toEqual(['# Briefback', 'acp', 'index.md', '# Kiro', 'feat']);

        type('deep');
        await settle();
        expect(layout()).toEqual(['# Kiro', 'feat', 'deep', 'er', 'x.md']);

        type('');
        runInAction(() => {
            state.roots = [KIRO];
        });
        await settle();
        expect(layout()).toEqual(['# Kiro', 'feat']);
    });

    it('says it is empty only while no root has a row, and does not offer a new row when there is no root', async () => {
        const state = observable({ roots: [KIRO_EMPTY()] });

        draw(props(scopeOf(() => state.roots)));
        await settle();
        expect(layout()).toEqual([]);
        expect(container.textContent).toContain('No documents yet');

        runInAction(() => {
            state.roots = [KIRO_EMPTY(), SPECS];
        });
        await settle();
        expect(layout()).toEqual(['# Specs', '001-a', 'readme.md']);
        expect(container.textContent).not.toContain('No documents yet');

        runInAction(() => {
            state.roots = [];
        });
        await settle();
        expect(container.textContent).toContain('No documents yet');

        // No folder to put anything in: the empty area has no menu.
        act(
            () =>
                void treeHost().dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
                )
        );
        await settle();
        expect(document.body.querySelector('[role="menu"]')).toBeNull();
    });

    it('makes a new file in the first root from the empty area, and in the root of a label from its own menu, completing the name', async () => {
        draw(props(scopeOf(() => [BRIEFBACK, SPECS])));
        await settle();

        const choose = async (label: string) => {
            await settle();
            act(
                () =>
                    void [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
                        .find(item => item.textContent === label)!
                        .click()
            );
            await settle();
        };
        const nameInput = () => container.querySelector<HTMLInputElement>('input[aria-label="New file name"]')!;
        const submit = async (value: string) => {
            act(() => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput(), value);
                nameInput().dispatchEvent(new Event('input', { bubbles: true }));
            });
            act(
                () =>
                    void nameInput().dispatchEvent(
                        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
                    )
            );
            await settle();
        };

        // The area below the rows is the first root.
        act(
            () =>
                void treeHost().dispatchEvent(
                    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
                )
        );
        await choose('New file');

        // The inline row is under the first label, after its folders.
        expect(layout()).toEqual(['# Briefback', 'acp', '', 'index.md', '# Specs', '001-a', 'readme.md']);

        await submit('idea');
        expect((await manager.provider.list('.briefback', 1)).map(entry => entry.path)).toContain('.briefback/idea.md');
        expect(manager.tabs.active?.path).toBe('.briefback/idea.md');

        // The label of the second root has a menu of its own.
        act(
            () =>
                void container
                    .querySelectorAll<HTMLElement>('[data-heading] > *')[1]!
                    .dispatchEvent(
                        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
                    )
        );
        await choose('New file');
        await submit('plan.md');

        expect((await manager.provider.list('specs', 1)).map(entry => entry.path)).toContain('specs/plan.md');
        expect(manager.tabs.active?.path).toBe('specs/plan.md');
    });

    it('is the tree as it was without a scope', async () => {
        draw({ scope: undefined });
        await settle();

        expect(labels()).toEqual([]);
        expect(layout()).toEqual(['specs', 'src']);
    });
});

/** A root with nothing in it, under a name nothing has. */
const KIRO_EMPTY = () => ({ id: 'empty', label: 'Empty', root: 'nowhere/at/all' });

describe('the preview of an HTML file', () => {
    const frame = () => container.querySelector('iframe');

    /** Stands in for the frame's window, whose page happy-dom does not load. */
    function watchFrame(element: HTMLIFrameElement) {
        const postMessage = vi.fn();

        Object.defineProperty(element, 'contentWindow', { configurable: true, value: { postMessage } });

        return { postMessage, load: () => act(() => void element.dispatchEvent(new Event('load'))) };
    }

    beforeEach(async () => {
        act(() => root.unmount());
        manager.dispose();
        manager = new FileManager({
            provider: new MemoryFileSystem({ 'page.html': '<h1>One</h1>\n', 'logo.svg': '<svg/>\n' }),
        });
        root = createRoot(container);
        await manager.start();
        await manager.open('page.html');
    });

    it("sends the live text to the host's frame once, and to a new frame when the text changes", async () => {
        // Nothing is fetched: only the element and its messages are looked at.
        draw({ previewFramePath: 'about:blank' });

        const first = frame()!;

        expect(first.getAttribute('src')).toBe('about:blank');
        expect(first.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
        expect(first.getAttribute('srcdoc')).toBeNull();
        expect(first.title).toBe('page.html');

        const sent = watchFrame(first);

        sent.load();
        sent.load();
        expect(sent.postMessage).toHaveBeenCalledExactlyOnceWith('<h1>One</h1>\n', '*');

        act(() => manager.tabs.active!.replaceText('<h1>Two</h1>\n'));

        const second = frame()!;

        expect(second).not.toBe(first);

        const sentAgain = watchFrame(second);

        sentAgain.load();
        expect(sentAgain.postMessage).toHaveBeenCalledExactlyOnceWith('<h1>Two</h1>\n', '*');
    });

    it('is static, with no scripts, when the host gives no frame page', () => {
        draw();

        expect(frame()!.getAttribute('sandbox')).toBe('');
        expect(frame()!.getAttribute('srcdoc')).toBe('<h1>One</h1>\n');
        expect(frame()!.getAttribute('src')).toBeNull();
    });

    it('gives way to the source on the toggle, and an SVG stays an image', async () => {
        draw({ previewFramePath: 'about:blank' });
        act(() => container.querySelector<HTMLElement>('[aria-label="Source"]')!.click());

        expect(manager.tabs.active!.view).toBe('source');
        expect(frame()).toBeNull();

        await act(async () => void (await manager.open('logo.svg')));

        expect(frame()).toBeNull();
        expect(container.querySelector('img[alt="logo.svg"]')).not.toBeNull();
    });
});

describe('on a phone', () => {
    const tree = () => container.querySelector('aside')!;
    const inFront = (element: Element) => element.closest('[inert]') === null;
    const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-label="File tree"]');
    const editor = () => container.querySelector('.cm-content');

    beforeEach(async () => {
        vi.stubGlobal('matchMedia', () => ({
            matches: true,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
        }));
        box.width = 390;
        act(() => root.unmount());
        root = createRoot(container);
    });

    afterEach(() => vi.unstubAllGlobals());

    it('shows the tree first, the file once it is opened, and the tree again on its button', async () => {
        const onSidebarToggle = vi.fn();

        draw({ onSidebarToggle, sidebarOpen: false });
        await settle();

        expect(inFront(tree())).toBe(true);
        expect(toggle()).toBeNull();

        const row = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
            element => element.textContent === 'a.ts'
        )!;

        act(() => row.click());
        await settle();

        expect(inFront(tree())).toBe(false);
        expect(inFront(editor()!)).toBe(true);

        act(() => toggle()!.click());
        await settle();

        expect(inFront(tree())).toBe(true);
        expect(inFront(editor()!)).toBe(false);
        expect(onSidebarToggle).not.toHaveBeenCalled();
    });

    it('shows a file that was opened before the view was drawn', async () => {
        await manager.open('b.ts');
        draw({ onSidebarToggle: () => undefined, sidebarOpen: true });
        await settle();

        expect(inFront(tree())).toBe(false);
        expect(inFront(editor()!)).toBe(true);
    });

    it('comes back to the tree when the last file closes', async () => {
        await manager.open('b.ts');
        draw();
        await settle();
        act(() => manager.close('b.ts'));
        await settle();

        expect(inFront(tree())).toBe(true);
    });

    it('saves from a button where the keyboard is drawn on the screen', async () => {
        await manager.open('b.ts');
        draw();
        await settle();

        const save = () => container.querySelector<HTMLButtonElement>('button[aria-label="Save"]');

        expect(editor()!.getAttribute('contenteditable')).toBe('true');
        expect(save()).toBeNull();

        act(() => manager.tabs.active!.replaceText('edited\n'));
        await settle();
        act(() => save()!.click());
        await settle();

        expect(manager.tabs.active!.dirty).toBe(false);
        expect(save()).toBeNull();
    });
});
