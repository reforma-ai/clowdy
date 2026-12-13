import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';

import { PressesHotkey } from '../../hotkeys';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import { SIDE_PANEL_TAB_LABELS } from '../sidePanel/commands';
import { PANEL_MEMORY_OPTIONS, panelMemory } from '../sidePanel/panelMemoryPreference';
import { panelOrder } from '../sidePanel/panelOrder';
import { SIDE_PANEL_TAB_ICONS } from '../sidePanel/tabIcons';

/** The rail's order and the digit assigned to each position. */
export function PanelOrderSettings() {
    const alwaysShow = alwaysShowInfo.enabled;

    return (
        <SettingsLayout.Section title="Side panel">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    title="Remember right panel tab"
                    description="Choose where Clowdy remembers which right panel tab is open"
                >
                    <Select
                        aria-label="Remember right panel tab"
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
                    title="Always show chat info"
                    description="Show chat info when no other side panel is open"
                >
                    <Switch
                        aria-label="Always show chat info"
                        size="sm"
                        isSelected={alwaysShow}
                        onChange={enabled => alwaysShowInfo.setEnabled(enabled)}
                    />
                </SettingsLayout.Row>
                <SettingsLayout.Row
                    title="Close panel with last tab"
                    description="Close the side panel when you close its last file, terminal, browser tab or Ask chat"
                >
                    <Switch
                        aria-label="Close panel with last tab"
                        size="sm"
                        isSelected={closeWithLastTab.enabled}
                        onChange={enabled => closeWithLastTab.setEnabled(enabled)}
                    />
                </SettingsLayout.Row>
            </SettingsLayout.Card>
            <Text variant="sm" color="secondary">
                Drag to reorder tabs and their shortcuts
            </Text>
            <SortableList
                aria-label="Side panel order"
                items={panelOrder.order}
                getKey={tab => tab}
                getTextValue={tab => SIDE_PANEL_TAB_LABELS[tab]}
                onChange={items => panelOrder.setOrder(items)}
                getDragHandleOptions={tab => ({
                    variant: 'surface',
                    edgeOffset: '10',
                    disabled: tab === 'info' && alwaysShow,
                })}
            >
                {tab => {
                    const { icon: Icon, size } = SIDE_PANEL_TAB_ICONS[tab];
                    return (
                        <SettingsLayout.Card>
                            <SettingsLayout.Row
                                title={
                                    <Box as="span" direction="row" gap="md">
                                        <Box as="span" align="center" justify="center" style={{ width: 16 }}>
                                            <Icon width={size} height={size} aria-hidden />
                                        </Box>
                                        {SIDE_PANEL_TAB_LABELS[tab]}
                                    </Box>
                                }
                            >
                                <PressesHotkey
                                    presses={[
                                        [
                                            'mod',
                                            tab === 'info'
                                                ? '0'
                                                : String(
                                                      panelOrder.order.filter(item => item !== 'info').indexOf(tab) + 1
                                                  ),
                                        ],
                                    ]}
                                />
                            </SettingsLayout.Row>
                        </SettingsLayout.Card>
                    );
                }}
            </SortableList>
            <SettingsLayout.ListActions>
                <Button variant="ghost" color="secondary" size="sm" onPress={() => panelOrder.reset()}>
                    Reset order
                </Button>
            </SettingsLayout.ListActions>
        </SettingsLayout.Section>
    );
}
