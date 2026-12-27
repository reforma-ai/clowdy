import { Collapsible, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { FileDiffStat } from '@clowdy/components/DiffStat';
import { GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, Diff } from '@clowdy/icons/14';
import { useState } from 'react';

import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { chatFolder } from '../agents/agentTree';
import { binarySizeLabel, CHANGE_KIND_VIEW, filesWords, splitPath } from '../changes/gitSummary';
import { openRunInChanges } from '../changes/openRunInChanges';
import { chatPlace, currentPlace, isPlaceReady } from '../sidePanel/currentPlace';
import { ComposerBanner, ComposerBannerHeader, ComposerBannerList, ComposerBannerStatus } from './ComposerBanner';
import { FILE_REFERENCE_DRAG_TYPE, fileReferences } from './fileReferences';
import styles from './LastRunPlate.module.css';
import { isLastRunCurrent, lastRunScope, plateFilesOf, plateTotals, rowLabel } from './lastRunRows';
import listStyles from './SummaryBranchLists.module.css';
import { SummaryGroup } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { useLastRunChanges } from './useLastRunChanges';

import type { Chat, GitChangedFile, GitScope, Run, StreamItem } from '@clowdy/protocol';
import type { RepositoryChanges } from '../changes/PlaceChanges';
import type { Place } from '../sidePanel/currentPlace';

/** The path of a file as the Changes tab's cards write it, as the row's label: the folder dimmed and the name after it. A path too long for its room is cut at its start, so the name stays. */
function PathLabel({ path }: { path: string }) {
    const { folder, name } = splitPath(path);

    return (
        <Text slot="label" className={styles.path} dir="rtl" title={path}>
            <bdi dir="ltr">
                {folder && (
                    <Text variant="xs" color="secondary">
                        {folder}
                    </Text>
                )}
                <Text variant="xs">{name}</Text>
            </bdi>
        </Text>
    );
}

/**
 * One changed file of the run, a row of the design system's list: the letter of what happened to it, its path, and its lines at the end. A screen reader hears the row as what
 * happened, the path and the lines (`rowLabel`), so the letter and the lines are hidden from it. Its action opens the Changes tab on the run with the file's card up.
 */
function Row({ file }: { file: GitChangedFile }) {
    const kind = CHANGE_KIND_VIEW[file.kind];

    return (
        <GridListItem
            id={`file:${file.path}`}
            data-diff-row
            data-reference-path={file.path}
            ref={node => {
                if (node) node.draggable = true;
            }}
            textValue={rowLabel(file)}
            icon={
                <Text variant="xs" weight="medium" color={kind.color} className={styles.glyph} aria-hidden>
                    {kind.glyph}
                </Text>
            }
            endAffix={
                file.additions !== undefined && file.deletions !== undefined ? (
                    <FileDiffStat added={file.additions} removed={file.deletions} />
                ) : file.binary ? (
                    <Text variant="xs" color="secondary">
                        {binarySizeLabel(file)}
                    </Text>
                ) : undefined
            }
        >
            <PathLabel path={file.path} />
        </GridListItem>
    );
}

function RunFiles({
    changes,
    onOpen,
    place,
    preview = false,
}: {
    changes: RepositoryChanges;
    onOpen: (path: string) => void;
    place: Place;
    preview?: boolean;
}) {
    const [all, setAll] = useState(false);
    const files = preview && !all ? changes.files.slice(0, 5) : changes.files;
    const truncated = changes.truncated || changes.files.length < changes.fileCount;

    return (
        <ComposerBannerList
            label={m.desktop_conversation_files_the_run_changed()}
            onAction={id => {
                if (id === 'show-all') setAll(value => !value);
                else onOpen(id.slice(5));
            }}
            onDragStart={event => {
                const path = (event.target as HTMLElement).closest<HTMLElement>('[data-reference-path]')?.dataset
                    .referencePath;
                if (!path) return;
                event.dataTransfer.setData(
                    FILE_REFERENCE_DRAG_TYPE,
                    JSON.stringify(fileReferences(place, [{ path, kind: 'file' }]))
                );
                event.dataTransfer.effectAllowed = 'copy';
            }}
        >
            {files.map(file => (
                <Row key={file.path} file={file} />
            ))}
            {preview && changes.files.length > 5 && (
                <GridListItem
                    id="show-all"
                    plateless="always"
                    className={listStyles.reveal}
                    aria-expanded={all}
                    textValue={m.desktop_show_files()}
                    icon={<ChevronDown className={listStyles.chevron} data-expanded={all || undefined} />}
                >
                    <Text slot="label" variant="xs" color="secondary" className={listStyles.revealLabel}>
                        {all
                            ? m.desktop_conversation_show_fewer_files()
                            : truncated
                              ? m.desktop_conversation_show_first_files({ count: changes.files.length })
                              : m.desktop_conversation_show_all_files({ count: changes.files.length })}
                    </Text>
                </GridListItem>
            )}
        </ComposerBannerList>
    );
}

function RunLineTotals({ changes }: { changes: RepositoryChanges }) {
    const totals = plateTotals(changes);
    if (!totals.additions && !totals.deletions) return null;

    return (
        <span className={styles.counts}>
            {totals.additions && (
                <Text variant="xs" color="success">
                    {totals.additions}
                </Text>
            )}
            {totals.deletions && (
                <Text variant="xs" color="danger">
                    {totals.deletions}
                </Text>
            )}
        </span>
    );
}

function lastRunHeading(fileCount: number, commitCount: number | undefined): string {
    const hasCommits = commitCount !== undefined && commitCount > 0;

    if (fileCount > 0 && hasCommits) {
        return `${m.desktop_shell_result_files_changed({ count: fileCount })}, ${m.desktop_settings_git_commit_count({ count: commitCount })}`;
    }

    if (hasCommits) return m.desktop_settings_git_commit_count({ count: commitCount });

    return m.desktop_shell_result_files_changed({ count: fileCount });
}

function RunTotals({ changes, commitCount }: { changes: RepositoryChanges; commitCount?: number }) {
    const hasCommits = commitCount !== undefined && commitCount > 0;
    const summaryLabel =
        changes.fileCount > 0 && hasCommits
            ? `${filesWords(changes.fileCount)}, ${m.desktop_settings_git_commit_count({ count: commitCount })}`
            : hasCommits
              ? m.desktop_settings_git_commit_count({ count: commitCount })
              : filesWords(changes.fileCount);

    return (
        <>
            <Text variant="xs" color="secondary">
                {summaryLabel}
            </Text>
            <RunLineTotals changes={changes} />
        </>
    );
}

/** A one-line summary of the run that opens to show all its changed files in a scrollable list. */
function RunPlate({
    changes,
    commitCount,
    onOpen,
    place,
}: {
    changes: RepositoryChanges;
    commitCount?: number;
    onOpen: (path: string) => void;
    place: Place;
}) {
    const heading = lastRunHeading(changes.fileCount, commitCount);

    if (changes.fileCount === 0) {
        return (
            <ComposerBanner
                role="group"
                className={styles.streamCard}
                aria-label={m.desktop_conversation_changes_from_the_last_run()}
            >
                <ComposerBannerStatus icon={<Diff />}>{heading}</ComposerBannerStatus>
            </ComposerBanner>
        );
    }

    return (
        <ComposerBanner
            role="group"
            className={styles.streamCard}
            aria-label={m.desktop_conversation_changes_from_the_last_run()}
        >
            <Collapsible as="Fragment" defaultOpen={false}>
                {({ state }) => (
                    <>
                        <CollapsibleTrigger asChild>
                            <ComposerBannerHeader
                                icon={<Diff />}
                                expanded={state.isExpanded}
                                summary={<RunLineTotals changes={changes} />}
                            >
                                {heading}
                            </ComposerBannerHeader>
                        </CollapsibleTrigger>
                        <RunFiles changes={changes} place={place} onOpen={onOpen} />
                    </>
                )}
            </Collapsible>
        </ComposerBanner>
    );
}

/** The plate's changes of the chat's last run, with the place and the scope they are of. */
export interface LastRunPlateData {
    changes: RepositoryChanges;
    commitCount?: number;
    place: Place;
    scope: GitScope;
}

/** The run's files in Info, with the same rows as the composer plate. */
export function SummaryLastRun({ chat, lastRun }: { chat: Chat; lastRun: LastRunPlateData }) {
    const root = useRootStore();
    const project = useProjectState();
    const close = useCloseSummary();
    const { changes, commitCount, place, scope } = lastRun;

    return (
        <SummaryGroup
            title={m.desktop_run_last()}
            collapseId="lastRun"
            summary={
                <span className={styles.counts}>
                    <RunTotals changes={changes} commitCount={commitCount} />
                </span>
            }
        >
            {changes.fileCount > 0 && (
                <Collapsible as="Fragment" defaultOpen>
                    <RunFiles
                        key={scope}
                        changes={changes}
                        place={place}
                        preview
                        onOpen={path => {
                            if (openRunInChanges(root, project.id, place, chat.id, scope, path)) close();
                        }}
                    />
                </Collapsible>
            )}
        </SummaryGroup>
    );
}

/**
 * What the last run plate would draw, or nothing: the run's list is read only while the plate could be drawn (the chat at rest after such a run and the person has not
 * written since, `isLastRunCurrent`), so a run that works or a message the person has written reads nothing, and the answer of a scope never changes, so there is nothing to refresh.
 * `items` are the stream's, which the caller reads only while the run rests; without them nothing is read. The summary button asks the same before it is drawn.
 */
export function useLastRunPlate(
    chat: Chat | undefined,
    run: Run | undefined,
    items: readonly StreamItem[] | undefined
): LastRunPlateData | undefined {
    const project = useProjectState();
    const ui = useProjectUi();
    const { folders } = project.project;
    const place = chat
        ? chatPlace(folders, chat, chatFolder(project.chats, folders, chat.id)?.folder)
        : currentPlace(project, ui);
    const scope: GitScope | undefined = chat ? lastRunScope(chat) : undefined;
    const commitCount = chat?.lastRun?.commitCount;
    const current =
        chat !== undefined && scope !== undefined && isPlaceReady(place) && isLastRunCurrent({ chat, run, items });
    const changes = plateFilesOf(useLastRunChanges(project.id, place, current ? scope : undefined), commitCount);

    return current && changes ? { changes, commitCount, place, scope } : undefined;
}

/**
 * The Changes summary over the message box after a run that changed files. The daemon took two trees of the chat's place around the run's turn
 * (`Chat.lastRun`), and the list is their difference, so it is what the run did whatever happens to the files afterwards. It is drawn while the chat is at rest after such a run and
 * the person has not written since: not while a run works, not with a message waiting in the queue or sent after the run, not for a run that changed nothing, and not when the
 * list of the run cannot be read (git has pruned the trees). It is drawn for a chat that cannot be written to as well. A press on a file opens the Changes tab on the run's scope with that file's
 * card up (`openRunInChanges`).
 */
export function LastRunPlate({
    chat,
    run,
    items,
}: {
    chat: Chat;
    run: Run | undefined;
    items: readonly StreamItem[] | undefined;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const plate = useLastRunPlate(chat, run, items);

    if (!plate) return null;

    const { changes, commitCount, place, scope } = plate;

    return (
        <RunPlate
            key={scope}
            changes={changes}
            commitCount={commitCount}
            place={place}
            onOpen={path => void openRunInChanges(root, project.id, place, chat.id, scope, path)}
        />
    );
}
