import { Box } from '@clowdy/components/Box';
import { Modal } from '@clowdy/components/Modal';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import { RootStoreProvider } from '../../../stores';
import styles from './SpaceFoldersDialog.module.css';
import { SpaceFoldersEditor, type SpaceFoldersEditorProps } from './SpaceFoldersEditor';

/** The Space menu opens the same editor that Settings shows inline. */
export function openSpaceFoldersDialog(options: SpaceFoldersEditorProps): void {
    let active = true;
    const close = () => {
        active = false;
    };
    const retry = options.preparation?.retry;
    const preparation = options.preparation && {
        ...options.preparation,
        retry:
            retry &&
            (() => {
                close();
                void modal.close().then(retry);
            }),
    };

    const modal = Modal.create({
        width: 520,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        closeButton: true,
        handle: false,
        ariaLabel: m.desktop_settings_edit_space_folders(),
        onCancel: close,
        onClose: close,
        component: (
            <RootStoreProvider value={options.root}>
                <div className={styles.dialog}>
                    <SpaceFoldersEditor
                        {...options}
                        preparation={preparation}
                        isOpen={() => active}
                        frame={(device, content) => (
                            <>
                                <Box
                                    direction="row"
                                    align="center"
                                    justify="between"
                                    gap="md"
                                    className={styles.heading}
                                >
                                    <Text variant="heading-3" truncate>
                                        {m.desktop_settings_edit_space_folders()}
                                    </Text>
                                    {device}
                                </Box>
                                {content}
                            </>
                        )}
                    />
                </div>
            </RootStoreProvider>
        ),
    });
}
