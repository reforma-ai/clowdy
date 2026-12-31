import { For } from '@clowdy/components/For';
import { Hotkey } from '@clowdy/components/Hotkey';
import { Menu, MenuItem, SubmenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { ChevronRight } from '@clowdy/icons/8';

import type { ReactNode } from 'react';

/** An item a host adds to the explorer's row menus and to the menu of a file's tab. */
export interface FileMenuItem {
    id: string;
    label: string;
    icon?: ReactNode;
    /** Put this item before the menu's own actions, rather than after them. */
    placement?: 'first';
    /** A letter pressed with ⌘ (Ctrl off Mac) runs `onAction` on the focused row or selection, or while the menu is open. Shown beside the label. Not for an item with `children`. */
    hotkey?: string;
    onAction: () => void;
    /**
     * Items that open in a submenu beside this one. The item itself then does nothing when pressed (`onAction` is not called); the ids of the children are unique among
     * all the items of the menu, and a child has no ⌘ key of its own.
     */
    children?: FileMenuItem[];
}

const HOST_PREFIX = 'host:';

/** The items that run something: a submenu's children, in place of the submenu. */
function actionItems(items: readonly FileMenuItem[]): FileMenuItem[] {
    return items.flatMap(item => (item.children ? actionItems(item.children) : [item]));
}

/** Runs the host's item a menu key names; `false` when the key is one of the menu's own. */
export function runHostItem(items: readonly FileMenuItem[], key: string): boolean {
    if (!key.startsWith(HOST_PREFIX)) {
        return false;
    }

    actionItems(items)
        .find(item => HOST_PREFIX + item.id === key)
        ?.onAction();

    return true;
}

/** A host's item: a row of the menu, or a row that opens a submenu with its children. */
export function HostMenuItem({ item, onAction }: { item: FileMenuItem; onAction: (key: string) => void }) {
    if (item.children) {
        return (
            <SubmenuTrigger>
                <MenuItem
                    id={HOST_PREFIX + item.id}
                    icon={item.icon}
                    textValue={item.label}
                    endAffix={<ChevronRight />}
                >
                    {item.label}
                </MenuItem>
                <Popover spacing="xs">
                    <Menu aria-label={item.label} size="sm" onAction={key => onAction(String(key))}>
                        <For each={item.children}>
                            {child => <HostMenuItem key={child.id} item={child} onAction={onAction} />}
                        </For>
                    </Menu>
                </Popover>
            </SubmenuTrigger>
        );
    }

    return (
        <MenuItem
            id={HOST_PREFIX + item.id}
            icon={item.icon}
            textValue={item.label}
            endAffix={item.hotkey ? <Hotkey hotkey={['mod', item.hotkey]} /> : undefined}
        >
            {item.label}
        </MenuItem>
    );
}
