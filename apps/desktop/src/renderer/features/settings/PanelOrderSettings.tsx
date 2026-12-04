import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';

import { PressesHotkey } from '../../hotkeys';
import { SIDE_PANEL_TAB_LABELS } from '../sidePanel/commands';
import { panelOrder } from '../sidePanel/panelOrder';
import { railLabels } from '../sidePanel/railLabelsPreference';

/** The rail's labels, its order and the digit assigned to each position. */
export function PanelOrderSettings() {
    return (
        <SettingsLayout.Section
            title="Side panel"
            description="Show or hide tab labels, and drag to reorder tabs and their shortcuts"
        >
            <SettingsLayout.Card>
                <SettingsLayout.Row title="Show labels" description="Show the name under each tab icon">
                    <Switch size="sm" isSelected={railLabels.shown} onChange={shown => railLabels.setShown(shown)} />
                </SettingsLayout.Row>
            </SettingsLayout.Card>
            <SortableList
                aria-label="Side panel order"
                items={panelOrder.order}
                getKey={tab => tab}
                getTextValue={tab => SIDE_PANEL_TAB_LABELS[tab]}
                onChange={items => panelOrder.setOrder(items)}
                getDragHandleOptions={() => ({ variant: 'surface', edgeOffset: '10' })}
            >
                {tab => (
                    <SettingsLayout.Card>
                        <SettingsLayout.Row title={SIDE_PANEL_TAB_LABELS[tab]}>
                            <PressesHotkey
                                presses={[
                                    [
                                        'mod',
                                        tab === 'info'
                                            ? '0'
                                            : String(panelOrder.order.filter(item => item !== 'info').indexOf(tab) + 1),
                                    ],
                                ]}
                            />
                        </SettingsLayout.Row>
                    </SettingsLayout.Card>
                )}
            </SortableList>
            <Button variant="ghost" color="secondary" size="sm" onPress={() => panelOrder.reset()}>
                Reset order
            </Button>
        </SettingsLayout.Section>
    );
}
