import { Box } from '@clowdy/components/Box';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { type InfoPanelSection, infoPanelPreferences } from '../chats/infoPanelPreferences';
import { INFO_PANEL_SECTION_META } from '../chats/infoPanelSections';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';

const InfoPanelSectionRow = observer(function InfoPanelSectionRow({ section }: { section: InfoPanelSection }) {
    const meta = INFO_PANEL_SECTION_META[section];
    const Icon = meta.icon;
    return (
        <SettingsLayout.Row
            searchId={section === 'context' ? 'chat.context-usage' : undefined}
            icon={
                <Box as="span" align="center" justify="center" style={{ width: 16 }}>
                    <Icon width={meta.size} height={meta.size} aria-hidden />
                </Box>
            }
            title={meta.title}
            description={meta.description}
        >
            <Switch
                aria-label={meta.title}
                size="sm"
                isSelected={infoPanelPreferences.isShown(section)}
                onChange={shown => infoPanelPreferences.setShown(section, shown)}
            />
        </SettingsLayout.Row>
    );
});

/** Settings > Chat > Info panel: default display toggle plus per-section visibility and order. */
export const InfoPanelSettings = observer(function InfoPanelSettings() {
    const alwaysShow = alwaysShowInfo.enabled;

    return (
        <SettingsLayout.Section title={m.desktop_settings_info_panel()} searchId="chat.info-panel">
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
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
            </SettingsLayout.Card>
            <Text variant="sm" color="secondary">
                {m.desktop_settings_info_panel_hint()}
            </Text>
            <SettingsLayout.Card divided>
                <SortableList
                    aria-label={m.desktop_settings_info_panel_order()}
                    gap="none"
                    divided
                    items={infoPanelPreferences.order}
                    getKey={block => block}
                    getTextValue={block => INFO_PANEL_SECTION_META[block].title}
                    getDragHandleOptions={() => ({ variant: 'surface', edgeOffset: '10' })}
                    onChange={order => infoPanelPreferences.setOrder(order)}
                >
                    {block => <InfoPanelSectionRow section={block} />}
                </SortableList>
                <InfoPanelSectionRow section="context" />
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
});
