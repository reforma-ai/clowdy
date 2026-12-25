import { Modal } from '@clowdy/components/Modal';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { RootStoreProvider } from '../../../stores';
import { spaceFolderSetupAccount } from '../../spaceFolders/SpaceFolderSetup';
import { type SpaceFolderSetupScope, SpaceFolders, spaceFolderSetupConnection } from '../../spaceFolders/SpaceFolders';
import styles from './SpaceFoldersDialog.module.css';
import { SpaceFoldersEditor, type SpaceFoldersEditorProps } from './SpaceFoldersEditor';
import { useProjectsInfo } from './useProjectsInfo';

/** The Space menu opens the same editor that Settings shows inline. */
export function openSpaceFoldersDialog(options: SpaceFoldersEditorProps): void {
    const lifecycle = { active: true };
    const close = () => {
        lifecycle.active = false;
    };
    const space = options.root.spaceForUiProject(options.project.id);
    const connection = spaceFolderSetupConnection(options.root, space);
    const scope = space && connection ? { ...space, account: spaceFolderSetupAccount(connection) } : undefined;
    const setupOnly = options.root.selectedProjectId === options.project.id && options.root.backendOnlySelected;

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
                <SpaceFoldersDialog {...options} scope={scope} setupOnly={setupOnly} lifecycle={lifecycle} />
            </RootStoreProvider>
        ),
    });
}

const SpaceFoldersDialog = observer(function SpaceFoldersDialog({
    lifecycle,
    scope,
    setupOnly,
    ...options
}: SpaceFoldersEditorProps & { scope?: SpaceFolderSetupScope; setupOnly: boolean; lifecycle: { active: boolean } }) {
    const { root, project } = options;
    const current =
        spaceFolderSetupConnection(root, scope, scope?.account) &&
        root.projects.find(project => project.id === root.selectedProjectId);
    const editable = current || (setupOnly ? undefined : (root.projectById(project.id) ?? project));
    const { info } = useProjectsInfo({ refreshProjectId: editable?.id, reloadKey: JSON.stringify(editable?.folders) });
    const isOpen = () => lifecycle.active;
    return (
        <div className={styles.dialog}>
            <Text variant="heading-3">{m.desktop_settings_edit_space_folders()}</Text>
            <SpaceFolders scope={scope} projectName={project.name} isOpen={isOpen}>
                {editable && (
                    <SpaceFoldersEditor
                        key={editable.id}
                        {...options}
                        project={editable}
                        info={info.get(editable.id)}
                        isOpen={isOpen}
                    />
                )}
            </SpaceFolders>
        </div>
    );
});
