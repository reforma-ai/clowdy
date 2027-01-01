import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch } from '@clowdy/components/Switch';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { type InfoPanelSection, infoPanelPreferences } from '../chats/infoPanelPreferences';
import { INFO_PANEL_SECTION_META } from '../chats/infoPanelSections';
import styles from './InfoPanelSectionsDialog.module.css';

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

/** Modal dialog for toggling and reordering sections inside the chat Info panel. */
export function InfoPanelSectionsDialog({
    isOpen,
    onOpenChange,
}: {
    isOpen: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    return (
        <Dialog
            name="info-panel-sections"
            class={styles.dialogWindow}
            width={560}
            isOpen={isOpen}
            onOpenChange={onOpenChange}
            shadow
            closeButton
            closeOnEscape
            clickOut
            handle={false}
        >
            <InfoPanelSectionsDialogBody onClose={() => onOpenChange(false)} />
        </Dialog>
    );
}
