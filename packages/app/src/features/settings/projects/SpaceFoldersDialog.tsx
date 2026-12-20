import { Modal } from '@clowdy/components/Modal';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { RootStoreProvider } from '../../../stores';
import styles from './SpaceFoldersDialog.module.css';
import { SpaceFoldersEditor, type SpaceFoldersEditorProps } from './SpaceFoldersEditor';
import { useProjectsInfo } from './useProjectsInfo';

/** The Space menu opens the same editor that Settings shows inline. */
export function openSpaceFoldersDialog(options: SpaceFoldersEditorProps): void {
    const lifecycle = { active: true };
    const close = () => {
        lifecycle.active = false;
    };

    Modal.create({
        width: 460,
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
                <SpaceFoldersDialog {...options} lifecycle={lifecycle} />
            </RootStoreProvider>
        ),
    });
}

const SpaceFoldersDialog = observer(function SpaceFoldersDialog({
    lifecycle,
    ...options
}: SpaceFoldersEditorProps & { lifecycle: { active: boolean } }) {
    const projectId = options.project.id;
    const live = options.root.projectById(projectId) ?? options.project;
    const { info } = useProjectsInfo({ refreshProjectId: projectId, reloadKey: JSON.stringify(live.folders) });
    return (
        <div className={styles.dialog}>
            <Text variant="heading-3">{m.desktop_settings_edit_space_folders()}</Text>
            <SpaceFoldersEditor {...options} info={info.get(projectId)} isOpen={() => lifecycle.active} />
        </div>
    );
});
