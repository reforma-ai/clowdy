import * as m from '@clowdy/i18n/messages';

import { useProjectState, useRootStore } from '../../stores';
import { SourceControlStatus, useSourceControlRepository } from '../changes/SourceControlStatus';
import { useFolderGit } from '../openWith';
import styles from './SummaryChanges.module.css';
import { WorkspaceMenuButton } from './SummaryEnvironment';
import { SummaryGroup } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { type SummaryWords, stateNote } from './summaryNotes';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { PlaceFacts } from '../changes/gitFacts';

const WORDS: SummaryWords = {
    get pending() {
        return m.desktop_conversation_no_changes_until_the_worktree_is_made();
    },
    get reading() {
        return m.desktop_conversation_reading_the_changes();
    },
    unreadable: "Couldn't read the changes",
};

function WorkspaceSourceControl({
    facts,
    place,
    branch,
    pickerKey,
}: {
    facts: PlaceFacts;
    place: SummaryGit['place'];
    branch?: string;
    pickerKey: string;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const close = useCloseSummary();
    const git = useFolderGit(project.id, place.folder.id, place.workspace);
    const controls = useSourceControlRepository(facts, git, facts.provider);

    return (
        <SourceControlStatus
            facts={facts}
            place={place}
            git={git}
            controls={controls}
            archivedBranch={branch}
            pickerKey={pickerKey}
            onProblemPress={() => {
                root.ui.forProject(project.id).openSidePanelTab('changes');
                close();
            }}
        />
    );
}

export function SummaryChanges({ git, pickerKey }: { git: SummaryGit; pickerKey: string }) {
    const state = summaryGitState(git);

    return (
        <SummaryGroup
            title={m.desktop_conversation_workspace()}
            summary={<WorkspaceMenuButton key={pickerKey} git={git} pending={state.kind === 'pending'} />}
        >
            {state.kind === 'repository' && git.facts ? (
                <div className={styles.sourceControl}>
                    <WorkspaceSourceControl
                        facts={git.facts}
                        place={git.place}
                        branch={git.branch}
                        pickerKey={pickerKey}
                    />
                </div>
            ) : (
                stateNote(git, WORDS)
            )}
        </SummaryGroup>
    );
}
