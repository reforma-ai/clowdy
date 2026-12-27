import * as m from '@clowdy/i18n/messages';

import { useProjectState } from '../../stores';
import { SourceControl } from '../changes/SourceControl';
import { useFolderGit } from '../openWith';
import styles from './SummaryChanges.module.css';
import { SummaryGroup } from './SummaryRow';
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
            fallback={note && <div className={styles.note}>{note}</div>}
            pickerKey={pickerKey}
            onPullRequestOpen={close}
            groupRole={false}
            renderGroup={content => (
                <SummaryGroup title={m.desktop_workspace_source_control()} collapseId="changes">
                    {content}
                </SummaryGroup>
            )}
        />
    );
}
