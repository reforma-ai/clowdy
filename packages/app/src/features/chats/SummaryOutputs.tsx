import { Collapsible } from '@clowdy/components/Collapsible';
import { GridListItem, listBoxItemDataShow, RowActionButton, RowControls } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';
import { parsePullRequestUrl } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { useProjectState, useRootStore } from '../../stores';
import { resolveBackendFolderId } from '../backends/spaceSync';
import { useChatPullRequests } from '../changes/chatPullRequests';
import { usePullRequestTitles } from '../tasks/pullRequestTitles';
import { referenceView } from '../tasks/referenceView';
import { openReference } from '../tasks/taskNav';
import { isUrlReference, referenceKey } from '../tasks/taskReferences';
import { ComposerBannerList } from './ComposerBanner';
import { infoPanelPreferences } from './infoPanelPreferences';
import styles from './SummaryOutputs.module.css';
import { SummaryGroup } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { useChatOutputs } from './useChatOutputs';

import type { BackendFolder, Chat, ChatOutput, ProjectFolder, Task, TaskReference } from '@clowdy/protocol';

interface OutputEntry {
    key: string;
    reference: TaskReference;
    /** Where it came from when not from the chat itself: the title of a thread or the key of a task. */
    origin?: string;
    /** The chat's own entry, which can be taken off here. One of a task is taken off on the task. */
    own?: ChatOutput;
}

/**
 * The chat's outputs, then those of its tasks. One that both have is listed once, as the chat's. A task's pull request that Source control shows for the chat is left to it (`isListed`, by
 * address).
 */
export function chatOutputEntries(
    outputs: readonly ChatOutput[],
    tasks: readonly Pick<Task, 'key' | 'references'>[],
    isListed: (pullRequestUrl: string) => boolean,
    titleOf: (chatId: string) => string | undefined = () => undefined
): OutputEntry[] {
    const entries = new Map<string, OutputEntry>();

    for (const own of outputs) {
        const key = referenceKey(own.output);
        const origin = own.sourceChatId && (titleOf(own.sourceChatId) ?? own.sourceTitle);

        entries.set(key, { key, reference: own.output, origin, own });
    }

    for (const task of tasks) {
        for (const reference of task.references ?? []) {
            const key = referenceKey(reference);
            const request = reference.kind === 'url' ? parsePullRequestUrl(reference.url)?.url : undefined;

            if (!entries.has(key) && !(request && isListed(request)))
                entries.set(key, { key, reference, origin: task.key });
        }
    }

    return [...entries.values()];
}

/** The files of a backend's tasks name the folders of the backend. This gives them the folder of this device that is the same one, so they open here; one without such a folder stays as it is. */
export function withLocalFolders<T extends Pick<Task, 'references'>>(
    tasks: readonly T[],
    backendFolders: readonly BackendFolder[],
    folders: readonly ProjectFolder[]
): T[] {
    const localIds = new Map(
        folders.map(folder => [resolveBackendFolderId(backendFolders, folders, folder.id), folder.id] as const)
    );

    return tasks.map(task => ({
        ...task,
        references: task.references?.map(reference =>
            isUrlReference(reference)
                ? reference
                : { ...reference, folderId: localIds.get(reference.folderId) ?? reference.folderId }
        ),
    }));
}

/** The Info group for what the chat's work produced: the files, folders and links its agents added, and those of its tasks. A chat with none has no group. */
export const SummaryOutputs = observer(function SummaryOutputs({ chat }: { chat: Chat }) {
    const root = useRootStore();
    const project = useProjectState();
    const closeSummary = useCloseSummary();
    const { outputs, remove } = useChatOutputs(chat.id);
    const { items: requests, settled } = useChatPullRequests({ projectId: project.id, chatId: chat.id });
    const { source } = project;
    const { folders } = project.project;
    const tasks = project.tasksOfChat(chat.id);
    const listed = new Set(requests.map(({ link }) => link.url));
    const isSourceControlShown = infoPanelPreferences.isShown('changes');
    const entries = chatOutputEntries(
        outputs,
        source ? withLocalFolders(tasks, [...source.folders.values()], folders) : tasks,
        // Until the first read ends, a pull request waits, so it does not show here and then move.
        url => isSourceControlShown && (!settled || listed.has(url)),
        id => project.chats.get(id)?.title
    );

    const titleOf = usePullRequestTitles(entries.map(({ reference }) => reference));

    if (entries.length === 0) return null;

    const open = async (reference: TaskReference) => {
        if (await openReference(root, project, reference)) closeSummary();
    };

    return (
        <SummaryGroup title={m.desktop_workspace_outputs()} collapseId="outputs">
            <Collapsible as="Fragment" defaultOpen>
                <ComposerBannerList label={m.desktop_workspace_outputs()}>
                    {entries.map(({ key, reference, origin, own }) => {
                        // A folder of the backend that this device does not have: the row says where the file is and does not open it.
                        const isElsewhere =
                            !isUrlReference(reference) &&
                            !folders.some(folder => folder.id === reference.folderId) &&
                            project.referenceFolders.some(folder => folder.id === reference.folderId);
                        const view = referenceView(
                            reference,
                            isElsewhere ? project.referenceFolders : folders,
                            titleOf
                        );
                        const { name, icon, hint } = view;
                        const opens = view.opens && !isElsewhere;

                        return (
                            <GridListItem
                                key={key}
                                id={key}
                                textValue={origin ? `${name}, ${origin}` : name}
                                icon={icon}
                                onAction={opens ? () => void open(reference) : undefined}
                                className={styles.row}
                                endAffix={
                                    (origin || own) && (
                                        <span className={styles.end}>
                                            {origin && (
                                                <Text
                                                    variant="xs"
                                                    color="secondary"
                                                    className={styles.origin}
                                                    title={origin}
                                                    data-show={own && listBoxItemDataShow.itemRest}
                                                >
                                                    {origin}
                                                </Text>
                                            )}
                                            {own && (
                                                <RowControls data-show={listBoxItemDataShow.itemBoth}>
                                                    <RowActionButton
                                                        icon={<Close />}
                                                        label={m.desktop_remove_reference_named({ name })}
                                                        onPress={() => void remove(own)}
                                                    />
                                                </RowControls>
                                            )}
                                        </span>
                                    )
                                }
                            >
                                <Text
                                    slot="label"
                                    variant="xs"
                                    className={styles.name}
                                    title={hint}
                                    data-muted={opens ? undefined : true}
                                >
                                    {name}
                                </Text>
                            </GridListItem>
                        );
                    })}
                </ComposerBannerList>
            </Collapsible>
        </SummaryGroup>
    );
});
