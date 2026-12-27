import { Button } from '@clowdy/components/Button';
import { GridListItem, listBoxItemDataShow, RowControls } from '@clowdy/components/List';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronRight } from '@clowdy/icons/8';

import styles from './AgentList.module.css';

import type { ComponentProps, ReactNode } from 'react';

type Props = Omit<ComponentProps<typeof GridListItem>, 'children'> & {
    name: ReactNode;
    icon: ReactNode;
    collapsed: boolean;
    onToggle: () => void;
};

export function GroupHeader({ name, icon, collapsed, onToggle, text, className, onContextMenu, ...props }: Props) {
    return (
        <GridListItem
            plateless
            {...props}
            text={text}
            className={className ? `${styles.group} ${className}` : styles.group}
            onContextMenu={onContextMenu}
        >
            <span className={styles.groupTitle} data-list-highlight-target="">
                <span className={styles.groupIcon} data-show={listBoxItemDataShow.itemRest}>
                    {icon}
                </span>
                <RowControls
                    className={styles.groupFold}
                    data-show={listBoxItemDataShow.itemHover}
                    onContextMenu={onContextMenu}
                >
                    <Button
                        variant="filling"
                        color="secondary"
                        size="xs"
                        iconOnly
                        className={styles.groupToggle}
                        aria-label={`${collapsed ? m.desktop_conversation_expand() : m.desktop_conversation_collapse()} ${text}`}
                        aria-expanded={!collapsed}
                        onPress={onToggle}
                    >
                        {collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
                    </Button>
                </RowControls>
                {name}
            </span>
        </GridListItem>
    );
}
