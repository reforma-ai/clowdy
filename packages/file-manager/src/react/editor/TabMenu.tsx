import { For } from '@clowdy/components/For';
import { Menu, MenuItem, MenuSection, MenuSeparator } from '@clowdy/components/List';
import { Popover, PopoverScroll, type UseContextMenuResult } from '@clowdy/components/Popover';
import { Show } from '@clowdy/components/Show';
import * as m from '@clowdy/i18n/messages';
import { Close, Folder } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { HostMenuItem, runHostItem } from '../HostMenuItem';
import { closeTab, closeTabs } from './closeTab';

import type { TextDocument } from '../../documents/TextDocument';
import type { FileManager } from '../../FileManager';
import type { FileEntry } from '../../provider';
import type { FileMenuItem } from '../HostMenuItem';

/** What the view gives the menus of its tabs. */
export interface TabMenuActions {
    /** The host's items, the same ones the file's row in the tree gets. */
    menuItems?: (targets: readonly FileEntry[]) => FileMenuItem[];
    /** Shows the file in the tree; without it the menu has no such item. */
    onShowInTree?: (path: string) => void;
}

interface TabMenuProps extends TabMenuActions {
    manager: FileManager;
    document: TextDocument;
    contextMenu: UseContextMenuResult;
}

/**
 * The right-click menu of a file's tab: the host's items for the file, Show in file tree, and closing. What changes the file itself (Rename, Paste, Delete) is only in the
 * tree. A tab whose file is gone can only be closed.
 */
export const TabMenu = observer(function TabMenu({
    manager,
    document,
    contextMenu,
    menuItems,
    onShowInTree,
}: TabMenuProps) {
    const { documents } = manager.tabs;
    const hostItems = document.deleted ? [] : (menuItems?.([{ path: document.path, kind: 'file' }]) ?? []);
    const canShow = !document.deleted && onShowInTree !== undefined;

    const handleAction = (key: string) => {
        contextMenu.close();

        if (runHostItem(hostItems, key)) {
            return;
        }

        switch (key) {
            case 'show-in-tree':
                onShowInTree?.(document.path);

                return;
            case 'close':
                void closeTab(manager, document);

                return;
            case 'close-others':
                manager.tabs.activate(document.path);
                void closeTabs(
                    manager,
                    documents.filter(other => other !== document)
                );

                return;
            case 'close-all':
                void closeTabs(manager, documents.slice());
        }
    };

    return (
        <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
            <PopoverScroll>
                <Menu aria-label={m.common_file_actions()} size="sm" onAction={key => handleAction(String(key))}>
                    <Show when={hostItems.length > 0 || canShow}>
                        <MenuSection>
                            <For each={hostItems.filter(item => item.placement === 'first')}>
                                {item => <HostMenuItem key={item.id} item={item} onAction={handleAction} />}
                            </For>
                            <For each={hostItems.filter(item => item.placement !== 'first')}>
                                {item => <HostMenuItem key={item.id} item={item} onAction={handleAction} />}
                            </For>
                            <Show when={canShow}>
                                <MenuItem id="show-in-tree" icon={<Folder />}>
                                    {m.common_show_in_file_tree()}
                                </MenuItem>
                            </Show>
                        </MenuSection>
                        <MenuSeparator />
                    </Show>
                    <MenuSection>
                        <MenuItem id="close" icon={<Close />}>
                            {m.common_close()}
                        </MenuItem>
                        <MenuItem id="close-others" icon={<Close />} isDisabled={documents.length < 2}>
                            {m.common_close_others()}
                        </MenuItem>
                        <MenuItem id="close-all" icon={<Close />}>
                            {m.common_close_all()}
                        </MenuItem>
                    </MenuSection>
                </Menu>
            </PopoverScroll>
        </Popover>
    );
});
