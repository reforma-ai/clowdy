import type { Chat, Run, StreamItem, StreamItemBody } from '@clowdy/protocol';
import type { FixtureData } from './fixtureData';

export const FIXTURE_AUTOMATION_CHAT_ID = 'c-automation';

/** What the command answers, as `cli/action-result.ts` prints it. */
const answerOf = (id: string, name: string, version: number) =>
    JSON.stringify({ id, name, enabled: false, version, verifiedVersion: null, problems: [] });

/**
 * Adds to `data` a chat whose agent saved automations of `features/backends/fixtureAutomations.ts`: a changed one and a new one that wait for a confirmation, one that is confirmed, and one that was deleted since.
 * Only with `?automations`: a chat more moves the counts and the order other screens' tests read.
 */
export function withFixtureAutomationSaves(data: FixtureData, now = Date.now()): FixtureData {
    const ago = (minutes: number) => now - minutes * 60_000;
    const orchestrator = data.runs.find(run => run.id === 'r-orch-1') as Run;
    const runId = 'r-orch-automation';
    const title = 'Automate the release';
    const said = 'The release now runs the tests before it writes the notes. It does not work until you confirm it.';
    let calls = 0;
    const save = (command: string, output: string): StreamItemBody => ({
        kind: 'tool',
        toolCallId: `tc-automation-${++calls}`,
        name: 'Bash',
        state: 'done',
        input: { command },
        output,
    });
    const entries: Array<[number, StreamItemBody]> = [
        [14, { kind: 'user', text: 'Run the tests before the release notes, and keep the upkeep at night.' }],
        [13, save('clowdy automation new --file /tmp/old.json', answerOf('auto_gone', 'Weekly cleanup', 1))],
        [
            12,
            save(
                'clowdy automation save "Nightly upkeep" --base 1 --file /tmp/upkeep.json',
                answerOf('auto_upkeep', 'Nightly upkeep', 1)
            ),
        ],
        [
            11,
            save(
                'clowdy automation save "Release notes" --base 1 --file /tmp/release.json',
                answerOf('auto_release', 'Release notes', 2)
            ),
        ],
        [
            10.5,
            save(
                'cat > /tmp/triage.json <<EOF\n{}\nEOF\nclowdy automation new --file /tmp/triage.json',
                answerOf('auto_triage', 'Morning triage', 1)
            ),
        ],
        [10, { kind: 'assistant', done: true, text: said }],
    ];
    data.items[runId] = entries.map(
        ([minutes, body], index): StreamItem => ({
            id: `${runId}-${index + 1}`,
            runId,
            seq: index + 1,
            at: ago(minutes),
            body,
        })
    );
    const made = {
        projectId: orchestrator.projectId,
        engine: orchestrator.engine,
        ...(orchestrator.model && { model: orchestrator.model }),
    };
    data.runs.push({
        ...made,
        id: runId,
        rootRunId: runId,
        chatId: FIXTURE_AUTOMATION_CHAT_ID,
        role: 'orchestrator',
        name: 'Orchestrator automation',
        summary: title,
        status: 'succeeded',
        result: said,
        createdAt: ago(14),
        startedAt: ago(14),
        finishedAt: ago(10),
    });
    data.chats.push({
        ...made,
        id: FIXTURE_AUTOMATION_CHAT_ID,
        title,
        mode: 'autopilot',
        orchestratorRunId: runId,
        createdAt: ago(14),
        updatedAt: ago(10),
    } satisfies Chat);
    return data;
}
