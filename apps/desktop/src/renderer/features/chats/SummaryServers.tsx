import { Button } from '@clowdy/components/Button';
import { Collapsible } from '@clowdy/components/Collapsible';
import { GridListItem, listBoxItemDataShow, RowControls } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';

import { useProjectState, useRootStore } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import { EDIT_LAUNCH_FILE_FAILURE } from '../servers/addServer';
import { ServerGridItem, type ServerHandlers } from '../servers/ServerRow';
import { SERVERS_STALE_NOTE } from '../servers/serversStore';
import { useServers } from '../servers/useServers';
import { placePath } from '../sidePanel/currentPlace';
import { ComposerBannerList } from './ComposerBanner';
import { SummaryGroup } from './SummaryRow';
import styles from './SummaryServers.module.css';

import type { ProjectId, ServerFileProblem } from '@clowdy/protocol';
import type { ServerRow } from '../servers/serversStore';
import type { ServerActions } from '../servers/useServers';
import type { Place } from '../sidePanel/currentPlace';

/** What the controls of a row do in Info: a server that runs opens in a new tab of the Browser, as nothing there is waiting for it, or in the system browser while the built-in browser is off (`openServer`). */
function handlersOf(actions: ServerActions): ServerHandlers {
    return {
        start: row => void actions.start(row.server),
        stop: row => void actions.stop(row.server),
        open: row => void actions.open(row.server, 'new-tab'),
        output: row => void actions.showOutput(row.server),
    };
}

/** A launch file the daemon could not use: what it could not read, why, and a way to the file. */
function FileProblemItem({ problem, onOpen }: { problem: ServerFileProblem; onOpen: (file: string) => void }) {
    const { file } = problem;

    return (
        <GridListItem
            id={`problem:${file}`}
            textValue={m.desktop_connections_read_server_file({ file })}
            className={styles.problem}
            data-testid="server-file-problem"
            onAction={() => onOpen(file)}
            icon={<AttentionCircle />}
            endAffix={
                <RowControls>
                    <Button
                        size="xs"
                        variant="ghost"
                        color="secondary"
                        data-show={listBoxItemDataShow.itemBoth}
                        onPress={() => onOpen(file)}
                    >
                        {m.common_open_file()}
                    </Button>
                </RowControls>
            }
        >
            <Text slot="label" variant="xs" color="secondary" className={styles.label}>
                <span className={styles.name}>
                    {m.desktop_read_failed()} {file}
                </span>
                <span className={styles.note} title={problem.problem}>
                    {problem.problem}
                </span>
            </Text>
        </GridListItem>
    );
}

function ServerRows({
    rows,
    problems,
    actions,
    projectId,
    place,
}: {
    rows: ServerRow[];
    problems: ServerFileProblem[];
    actions: ServerActions;
    projectId: ProjectId;
    place: Place;
}) {
    const root = useRootStore();
    const handlers = handlersOf(actions);
    const openFile = async (file: string) => {
        if (!(await openInFiles(root, projectId, place, file)))
            toast.error({
                get title() {
                    return m.desktop_conversation_couldn_t_open_the_file();
                },
                message: file,
            });
    };

    return (
        <Collapsible as="Fragment" defaultOpen>
            <ComposerBannerList label={m.desktop_conversation_commands_and_links()}>
                {rows.map(row => (
                    <ServerGridItem
                        key={row.key}
                        row={row}
                        handlers={handlers}
                        actions={actions}
                        folder={placePath(place)}
                        compact
                    />
                ))}
                {problems.map(problem => (
                    <FileProblemItem key={problem.file} problem={problem} onOpen={file => void openFile(file)} />
                ))}
            </ComposerBannerList>
        </Collapsible>
    );
}

/**
 * The project's preview servers, as the last group of Info: each server of the chat's place (`.clowdy/launch.json` and `.claude/launch.json`, merged by the daemon) with its address and
 * the control for its state, and a row for a launch file that could not be read. The group is drawn only when there is something to list, so a project with no launch files shows
 * nothing, and nothing before the first read ends. On a remote host it says in one phrase that servers are not available there, and draws no row or control.
 * The list is read for as long as the group is drawn, which is as long as Info is (`useServers`), so nothing is read while Info is shut.
 */
export function SummaryServers({ place }: { place: Place }) {
    const project = useProjectState();
    const { explanation, servers, actions } = useServers(project.id, place);

    if (explanation !== undefined)
        return (
            <SummaryGroup title={m.desktop_conversation_commands_and_links()}>
                <Text variant="xs" color="secondary" className={styles.explanation}>
                    {explanation}
                </Text>
            </SummaryGroup>
        );

    if (!servers?.settled) return null;

    const { rows, problems } = servers;

    if (rows.length === 0 && problems.length === 0) return null;

    return (
        <SummaryGroup
            title={m.desktop_conversation_commands_and_links()}
            summary={
                // Where the entries are written: the launch file, opened to be edited. A link in the heading, quiet as the "Show all commits" row is, and as bright when it is pointed at.
                <Button
                    variant="inline"
                    color="secondary"
                    aria-label={m.desktop_conversation_configure_commands_and_links()}
                    onPress={() => void actions.addServer(EDIT_LAUNCH_FILE_FAILURE)}
                >
                    {m.desktop_settings_delegation_configure()}
                </Button>
            }
        >
            <ServerRows rows={rows} problems={problems} actions={actions} projectId={project.id} place={place} />
            {servers.stale && (
                <Text variant="xs" color="secondary" className={styles.explanation}>
                    {SERVERS_STALE_NOTE}
                </Text>
            )}
        </SummaryGroup>
    );
}
