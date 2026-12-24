import * as m from '@clowdy/i18n/messages';

import { useProjectState, useRootStore } from '../../stores';
import { SourceControl } from '../changes/SourceControl';
import { useFolderGit } from '../openWith';
import styles from './SummaryChanges.module.css';
import { useCloseSummary } from './summaryContext';
import { type SummaryWords, stateNote } from './summaryNotes';

import type { ChatId } from '@clowdy/protocol';
import type { SummaryGit } from './useSummaryGit';

const WORDS: SummaryWords = {
    get pending() {
        return m.desktop_conversation_no_changes_until_the_worktree_is_made();
    },
    get reading() {
        return m.desktop_conversation_reading_the_changes();
    },
    unreadable: "Couldn't read the changes",
};

export function SummaryChanges({ git, chatId, pickerKey }: { git: SummaryGit; chatId?: ChatId; pickerKey: string }) {
    const root = useRootStore();
    const project = useProjectState();
    const close = useCloseSummary();
    const { facts, place } = git;
    const folderGit = useFolderGit(project.id, place.folder.id, place.workspace, facts !== undefined);
    const note = stateNote(git, WORDS);

    return (
        <SourceControl
            facts={facts}
            place={place}
            git={folderGit}
            projectId={project.id}
            chatId={chatId}
            className={styles.sourceControl}
            fallback={note && <div className={styles.note}>{note}</div>}
            pickerKey={pickerKey}
            onPullRequestOpen={close}
            onProblemPress={() => {
                root.ui.forProject(project.id).openSidePanelTab('changes');
                close();
            }}
        />
    );
}
