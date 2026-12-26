import { Modal } from '@clowdy/components/Modal';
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
                        title={m.desktop_settings_edit_space_folders()}
                        isOpen={() => active}
                    />
                </div>
            </RootStoreProvider>
        ),
    });
}
