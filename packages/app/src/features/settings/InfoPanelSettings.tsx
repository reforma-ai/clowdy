import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { type InfoPanelSection, infoPanelPreferences } from '../chats/infoPanelPreferences';
import { INFO_PANEL_SECTION_META } from '../chats/infoPanelSections';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import styles from './InfoPanelSettings.module.css';

const InfoPanelSectionRow = observer(function InfoPanelSectionRow({ section }: { section: InfoPanelSection }) {
    const meta = INFO_PANEL_SECTION_META[section];
    const Icon = meta.icon;
    return (
        <SettingsLayout.Row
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

const InfoPanelSectionsDialogBody = observer(function InfoPanelSectionsDialogBody({
    onClose,
}: {
    onClose: () => void;
}) {
    return (
        <DialogLayout
            className={styles.dialogLayout}
            title={m.desktop_settings_info_panel_order()}
            description={m.desktop_settings_info_panel_hint()}
            actions={
                <>
                    <Button
                        className={styles.resetButton}
                        variant="ghost"
                        color="secondary"
                        onPress={() => infoPanelPreferences.reset()}
                    >
                        {m.desktop_settings_copy_reset()}
                    </Button>
                    <Button color="contrast" onPress={onClose}>
                        {m.desktop_conversation_done()}
                    </Button>
                </>
            }
        >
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
        </DialogLayout>
    );
});

/** Settings > Chat > Info panel: default display toggle plus a dialog for per-section visibility and order. */
export const InfoPanelSettings = observer(function InfoPanelSettings() {
    const alwaysShow = alwaysShowInfo.enabled;
    const [open, setOpen] = useState(false);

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
                <SettingsLayout.Row
                    searchId="chat.info-panel-sections"
                    title={m.desktop_settings_info_panel_order()}
                    description={m.desktop_settings_info_panel_hint()}
                >
                    <Button size="sm" onPress={() => setOpen(true)}>
                        {m.desktop_settings_copy_edit()}
                    </Button>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
            <Dialog
                name="info-panel-sections"
                class={styles.dialogWindow}
                width={560}
                isOpen={open}
                onOpenChange={setOpen}
                shadow
                closeButton
                closeOnEscape
                clickOut
                handle={false}
            >
                <InfoPanelSectionsDialogBody onClose={() => setOpen(false)} />
            </Dialog>
        </SettingsLayout.Section>
    );
});
