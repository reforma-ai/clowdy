import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, Edit } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { folderNames } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { CloneProgress } from '../../../shell/CloneProgress';
import { FolderList } from '../../../shell/FolderList';
import { localOnlyHint } from '../../remote/remoteView';
import { isRemoteDaemon } from '../../remote/useRemoteMode';
import { openFolderSettings } from './FolderWorkspaceDialog';
import styles from './ProjectDetail.module.css';
import { addFolders, locateFolderByDialog, removeFolder, reorderSpaceFolders } from './projectActions';
import { type FolderView, folderViews, missingFolderNote, type RemoteLink, siteName } from './projectView';

import type { Project, ProjectFolder, ProjectInfo } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';
import type { CloneJob } from '../../../shell/cloneJob';
import type { RootStore } from '../../../stores';

export interface SpaceFoldersEditorProps {
    root: RootStore;
    project: Project;
    info?: ProjectInfo;
}

export const SpaceFoldersEditor = observer(function SpaceFoldersEditor({
    root,
    project: initial,
    info,
    isOpen,
}: SpaceFoldersEditorProps & { isOpen?: () => boolean }) {
    const project = root.projectById(initial.id) ?? initial;
    const transport = root.transportFor({ projectId: project.id });
    const active = useRef(true);
    const queued = useRef(Promise.resolve());
    const [pending, setPending] = useState(false);
    const [clones, setClones] = useState<CloneJob[]>([]);
    const waiting = useRef(new Set<CloneJob>());
    const [order, setOrder] = useState<{ base: readonly ProjectFolder[]; folders: ProjectFolder[] }>();
    const folders = order?.base === project.folders ? order.folders : project.folders;

    const jobByPath = new Map(clones.map(job => [job.path, job]));
    const views = folderViews({ folders }, info);
    const rows: Array<{ path: string; view?: FolderView; job?: CloneJob }> = views.map(view => ({
        path: view.folder.path,
        view,
        job: jobByPath.get(view.folder.path),
    }));
    for (const job of clones) {
        if (!rows.some(row => row.path === job.path)) rows.push({ path: job.path, job });
    }
    const names = folderNames(rows.map(row => row.view?.folder ?? { path: row.path }));
    const entries = rows.map((entry, index) => ({ ...entry, name: names[index] ?? entry.path }));

    useEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
        };
    }, []);

    // A clone can finish while a confirmation is open, or while another clone is joining the space.
    function change(action: () => Promise<boolean | void>): Promise<boolean> {
        const done = queued.current.then(async () => {
            if (active.current) setPending(true);
            try {
                return (await action()) !== false;
            } catch (error) {
                toast.error({ message: displayError(error) });
                return false;
            } finally {
                if (active.current) setPending(false);
            }
        });
        queued.current = done.then(() => undefined);
        return done;
    }

    const add = (paths: string[]) => {
        if (paths.length && active.current && (isOpen?.() ?? true)) {
            void change(() => addFolders(root, project, paths));
        }
    };

    const startClone = (job: CloneJob) => {
        waiting.current.add(job);
        setClones(current => [...current, job]);
        void job.result.then(async path => {
            if (!waiting.current.delete(job)) return;
            if (path !== undefined) await change(() => addFolders(root, project, [path]));
            if (active.current) setClones(current => current.filter(candidate => candidate !== job));
        });
    };

    return (
        <FolderList
            revealActionsOnHover
            isBusy={pending}
            items={entries}
            getKey={entry => entry.path}
            getPath={entry => entry.path}
            getName={entry => entry.name}
            renderDetails={({ view, job }) => (
                <>
                    {view && <FolderState project={project} view={view} />}
                    {job && <CloneProgress job={job} />}
                </>
            )}
            renderActions={({ view, name }) =>
                view && (
                    <>
                        <LocateButton
                            view={view}
                            transport={transport}
                            onLocate={() => void change(() => locateFolderByDialog(root, project, view.folder))}
                            isDisabled={view.isMain && (info?.activeRuns ?? 0) > 0}
                        />
                        {view.remote && <RemoteButton remote={view.remote} />}
                        {!project.personal && (
                            <RenameFolderButton root={root} project={project} view={view} name={name} />
                        )}
                    </>
                )
            }
            canRemove={({ job, view }) => Boolean(job || (view && folders.length > 1))}
            onRemove={async ({ job, view }) => {
                if (job) {
                    if (!waiting.current.delete(job)) return false;
                    job.cancel();
                    setClones(current => current.filter(candidate => candidate !== job));
                    return !view;
                }
                if (!view) return false;
                const chats = info?.folders.find(folder => folder.folderId === view.folder.id)?.chats;
                return change(() => removeFolder(root, project, view.folder, chats, !view.missing));
            }}
            onReorder={next => {
                const reordered = next.flatMap(entry => entry.view?.folder ?? []);
                const base = project.folders;
                setOrder({ base, folders: reordered });
                void change(() => reorderSpaceFolders(root, project, reordered)).then(() => setOrder(undefined));
            }}
            canDrop={({ items, target }) => Boolean(target?.view && items.every(item => item.view))}
            onAdd={add}
            onClone={startClone}
            transport={transport}
        />
    );
});

/** Under a folder's path: that it is missing, or else a git remote that has no page to open. */
function FolderState({ project, view }: { project: Project; view: FolderView }) {
    if (view.missing)
        return (
            <Text variant="sm" color="warning">
                {missingFolderNote(project, view.isMain)}
            </Text>
        );

    return view.remote && !view.remote.href ? (
        <Text variant="sm" color="secondary" className={styles.value}>
            {view.remote.text}
        </Text>
    ) : null;
}

/**
 * For a folder that is gone from the disk: asks where it is now and moves the folder there, so its chats stay with it (`locateFolderByDialog`). Nothing for a folder that is
 * there, or in a window with no folder dialog. The main folder waits while agents work, as the page says under the list.
 */
function LocateButton({
    view,
    transport,
    isDisabled,
    onLocate,
}: {
    view: FolderView;
    transport: Transport;
    isDisabled: boolean;
    onLocate: () => void;
}) {
    if (!view.missing) return null;

    // The dialog picks a folder of this computer, not of the server the project's folders are on.
    if (isRemoteDaemon(transport))
        return (
            <Button variant="filling" color="secondary" size="sm" isDisabled disabledReason={localOnlyHint()}>
                {m.desktop_connections_locate()}
            </Button>
        );

    if (!window.desktop?.chooseDirectories) return null;

    return (
        <Tooltip content={m.desktop_settings_project_folder_pick()}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                aria-label={m.desktop_settings_project_locate_folder({ name: view.name })}
                isDisabled={isDisabled}
                onPress={onLocate}
            >
                {m.desktop_connections_locate()}
            </Button>
        </Tooltip>
    );
}

function RenameFolderButton({
    root,
    project,
    view,
    name,
}: {
    root: RootStore;
    project: Project;
    view: FolderView;
    name: string;
}) {
    return (
        <Tooltip content={m.desktop_settings_project_folder_rename()}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                iconOnly
                data-folder-rename
                aria-label={m.desktop_settings_project_rename_named_folder({ name })}
                onPress={() =>
                    openFolderSettings({
                        root,
                        projectId: project.id,
                        folderId: view.folder.id,
                        name,
                        section: 'name',
                    })
                }
            >
                <Edit />
            </Button>
        </Tooltip>
    );
}

/** The `origin` remote's page, when it names a repository on a web host: Open in GitHub, with the repository on hover. */
function RemoteButton({ remote }: { remote: RemoteLink }) {
    if (!remote.href) return null;

    const site = siteName(remote.href);

    return (
        <Tooltip content={remote.text}>
            <Button
                variant="filling"
                color="secondary"
                size="sm"
                href={remote.href}
                target="_blank"
                rel="noreferrer"
                data-folder-remote
            >
                {site === 'GitHub' ? <Github size={14} /> : <ArrowUpRight />}
                {`Open in ${site}`}
            </Button>
        </Tooltip>
    );
}
