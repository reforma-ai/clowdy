import { Menu, MenuItem, MenuSection, MenuSeparator } from '@clowdy/components/List';
import { Popover, PopoverScroll, type UseContextMenuResult, useContextMenu } from '@clowdy/components/Popover';
import { SwitchIndicator } from '@clowdy/components/Switch';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { type InfoPanelSection, infoPanelPreferences } from './infoPanelPreferences';
import { INFO_PANEL_SECTION_META } from './infoPanelSections';

import type { KeyboardEvent, MouseEvent } from 'react';

function isInfoMenuTarget(event: MouseEvent | KeyboardEvent): boolean {
    const target = event.target;
    return (
        !event.defaultPrevented &&
        target instanceof Element &&
        event.currentTarget.contains(target) &&
        !target.closest('input, textarea') &&
        !(target instanceof HTMLElement && target.isContentEditable)
    );
}

export function useInfoPanelMenu() {
    const contextMenu = useContextMenu();
    return {
        ...contextMenu,
        triggerProps: {
            onContextMenu(event: MouseEvent) {
                if (!isInfoMenuTarget(event)) return;
                const selection = event.currentTarget.ownerDocument.getSelection();
                if (selection && !selection.isCollapsed && selection.containsNode(event.target as Node, true)) return;
                contextMenu.areaProps.onContextMenu(event);
            },
            onKeyDown(event: KeyboardEvent) {
                if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                if (!isInfoMenuTarget(event)) return;
                event.preventDefault();
                event.stopPropagation();
                const { left, top } = (event.target as Element).getBoundingClientRect();
                contextMenu.openAt(left, top, event.currentTarget.ownerDocument);
            },
        },
    };
}

export const InfoPanelMenu = observer(function InfoPanelMenu({ contextMenu }: { contextMenu: UseContextMenuResult }) {
    const sections: InfoPanelSection[] = [...infoPanelPreferences.order, 'context'];
    const alwaysShow = alwaysShowInfo.enabled;
    const alwaysShowLabel = m.desktop_settings_copy_always_show_chat_info();

    return (
        <Popover {...contextMenu.popoverProps} placement="bottom start" width={240}>
            <PopoverScroll maxHeight="min(65vh, 22rem)">
                <Menu aria-label={m.desktop_settings_info_panel()} selectionAppearance="control" autoFocus="first">
                    <MenuSection
                        aria-label={alwaysShowLabel}
                        selectionMode="multiple"
                        selectedKeys={alwaysShow ? ['alwaysShow'] : []}
                        onSelectionChange={keys => alwaysShowInfo.setEnabled(keys === 'all' || keys.has('alwaysShow'))}
                    >
                        <MenuItem
                            id="alwaysShow"
                            text={alwaysShowLabel}
                            shouldCloseOnSelect={false}
                            endAffix={<SwitchIndicator size="sm" isSelected={alwaysShow} />}
                        />
                    </MenuSection>
                    <MenuSeparator />
                    <MenuSection
                        aria-label={m.desktop_settings_info_panel_order()}
                        selectionMode="multiple"
                        selectedKeys={sections.filter(section => infoPanelPreferences.isShown(section))}
                        onSelectionChange={keys => {
                            for (const section of sections) {
                                infoPanelPreferences.setShown(section, keys === 'all' || keys.has(section));
                            }
                        }}
                    >
                        {sections.map(section => {
                            const { icon: Icon, size, title } = INFO_PANEL_SECTION_META[section];
                            return (
                                <MenuItem
                                    key={section}
                                    id={section}
                                    icon={<Icon width={size} height={size} aria-hidden />}
                                    text={title}
                                    shouldCloseOnSelect={false}
                                    endAffix={
                                        <SwitchIndicator size="sm" isSelected={infoPanelPreferences.isShown(section)} />
                                    }
                                />
                            );
                        })}
                    </MenuSection>
                </Menu>
            </PopoverScroll>
        </Popover>
    );
});
