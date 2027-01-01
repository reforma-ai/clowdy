import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { PressesHotkey } from '../../hotkeys';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import { SIDE_PANEL_TAB_LABELS } from '../sidePanel/commands';
import { PANEL_MEMORY_OPTIONS, panelMemory } from '../sidePanel/panelMemoryPreference';
import { panelOrder } from '../sidePanel/panelOrder';
import { SIDE_PANEL_TAB_ICONS } from '../sidePanel/tabIcons';
import { InfoPanelSectionsDialog } from './InfoPanelSectionsDialog';
import styles from './PanelOrderSettings.module.css';

/** The rail's order and the digit assigned to each position, plus Info panel section configuration. */
export const PanelOrderSettings = observer(function PanelOrderSettings() {
    const alwaysShow = alwaysShowInfo.enabled;
    const [infoSectionsOpen, setInfoSectionsOpen] = useState(false);

    return (
        <SettingsLayout.Section title={m.desktop_settings_copy_side_panel()} searchId="appearance.side-panel">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    searchId="appearance.remember-panel-tab"
                    title={m.desktop_settings_copy_remember_right_panel_tab()}
                    description={m.desktop_settings_copy_choose_where_clowdy_remembers_which_right_panel_tab_is_open()}
                >
                    <Select
                        aria-label={m.desktop_settings_copy_remember_right_panel_tab()}
                        size="sm"
                        items={PANEL_MEMORY_OPTIONS}
                        selectedKey={panelMemory.mode}
                        onSelectionChange={(key: unknown) => {
                            const choice = PANEL_MEMORY_OPTIONS.find(option => option.id === key);
                            if (choice) panelMemory.setMode(choice.id);
                        }}
                    >
                        {option => <ListBoxItem id={option.id} text={option.label} />}
                    </Select>
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    searchId="appearance.always-show-chat-info"
                    title={m.desktop_settings_copy_always_show_chat_info()}
                    description={m.desktop_settings_copy_show_chat_info_when_no_other_side_panel_is_open()}
                >
                    <Switch
                        aria-label={m.desktop_settings_copy_always_show_chat_info()}
                        size="sm"
                        isSelected={alwaysShow}
                        onChange={enabled => alwaysShowInfo.setEnabled(enabled)}
                    />
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    searchId="appearance.close-panel-with-last-tab"
                    title={m.desktop_settings_copy_close_panel_with_last_tab()}
                    description={m.desktop_settings_copy_close_the_side_panel_when_you_close_its_last_file_terminal_browser_tab_or_ask_chat()}
                >
                    <Switch
                        aria-label={m.desktop_settings_copy_close_panel_with_last_tab()}
                        size="sm"
                        isSelected={closeWithLastTab.enabled}
                        onChange={enabled => closeWithLastTab.setEnabled(enabled)}
                    />
                </SettingsLayout.Row>
            </SettingsLayout.Card>
            <Text variant="sm" color="secondary">
                {m.desktop_settings_panel_order_hint()}
            </Text>
            <SettingsLayout.Card divided={false}>
                <SortableList
                    aria-label={m.desktop_settings_panel_order()}
                    gap="none"
                    divided
                    items={panelOrder.order}
                    getKey={tab => tab}
                    getTextValue={tab => SIDE_PANEL_TAB_LABELS[tab]}
                    onChange={items => panelOrder.setOrder(items)}
                    getDragHandleOptions={tab => ({
                        variant: 'surface',
                        edgeOffset: '10',
                        disabled: tab === 'info' && alwaysShow,
                        dimmed: false,
                    })}
                >
                    {tab => {
                        const { icon: Icon, size } = SIDE_PANEL_TAB_ICONS[tab];
                        const isInfo = tab === 'info';
                        const hotkey = (
                            <PressesHotkey
                                presses={[
                                    [
                                        'mod',
                                        isInfo
                                            ? '0'
                                            : String(panelOrder.order.filter(item => item !== 'info').indexOf(tab) + 1),
                                    ],
                                ]}
                            />
                        );
                        return (
                            <SettingsLayout.Row
                                searchId={isInfo ? 'appearance.info-panel-sections' : undefined}
                                title={
                                    <Box as="span" direction="row" gap="md">
                                        <Box as="span" align="center" justify="center" style={{ width: 16 }}>
                                            <Icon width={size} height={size} aria-hidden />
                                        </Box>
                                        {SIDE_PANEL_TAB_LABELS[tab]}
                                    </Box>
                                }
                            >
                                {isInfo && (
                                    <Button
                                        size="xs"
                                        className={styles.configureButton}
                                        aria-label={m.desktop_settings_info_panel_order()}
                                        onPress={() => setInfoSectionsOpen(true)}
                                    >
                                        {m.desktop_settings_delegation_configure()}
                                    </Button>
                                )}
                                {isInfo && alwaysShow ? <span className={styles.mutedHotkey}>{hotkey}</span> : hotkey}
                            </SettingsLayout.Row>
                        );
                    }}
                </SortableList>
            </SettingsLayout.Card>
            <SettingsLayout.ListActions>
                <Button variant="ghost" color="secondary" size="sm" onPress={() => panelOrder.reset()}>
                    {m.desktop_settings_panel_order_reset()}
                </Button>
            </SettingsLayout.ListActions>
            <InfoPanelSectionsDialog isOpen={infoSectionsOpen} onOpenChange={setInfoSectionsOpen} />
        </SettingsLayout.Section>
    );
});
