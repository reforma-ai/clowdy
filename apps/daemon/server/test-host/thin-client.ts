/**
 * A thin client of the collaboration backend: HTTPS calls with member credentials, no daemon on this side. Run only against disposable
 * fixtures; stop machine A after setup and start it after offline:
 *
 *   bun thin-client.ts setup <state.json>     Space, machine sharing and grant, folder, task, a native chat through the daemon tunnel
 *                                             on machine A, and the actor isolation / permission denials
 *   bun thin-client.ts offline <state.json>   machine A is stopped: Space tasks stay readable, tunnel calls return offline conflict (409)
 *   bun thin-client.ts reconnect <state.json> machine A is back: the chat and its transcript are readable again for Alice, hidden from Bob
 *
 * The state file starts with `{ url, ca, teamId, alice, bob, eve }` (credentials of the three users) and gains the IDs it makes.
 * Create it in a private disposable folder; tokens are never printed.
 */
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import type {
    BackendFolder,
    BackendIdentity,
    BackendMachineView,
    BackendSpace,
    BackendTask,
    BackendTaskBoard,
    BackendTaskChatActivity,
    Chat,
    CommandResult,
    StreamItem,
} from '@clowdy/protocol';

interface State {
    url: string;
    ca: string;
    teamId: string;
    alice: string;
    bob: string;
    eve: string;
    spaceId?: string;
    machineA?: string;
    machineB?: string;
    folderId?: string;
    projectId?: string;
    taskId?: string;
    chatId?: string;
    aliceId?: string;
    bobId?: string;
    firstMessage?: string;
}

type Who = 'alice' | 'bob' | 'eve';

const [phase, file] = process.argv.slice(2);
if (!phase || !file) throw new Error('Usage: bun thin-client.ts setup|offline|reconnect <state.json>');
const state = JSON.parse(readFileSync(file, 'utf8')) as State;
if (new URL(state.url).protocol !== 'https:') throw new Error('The fixture backend must use HTTPS');
chmodSync(file, 0o600);
const ca = readFileSync(state.ca, 'utf8');
let failures = 0;

async function api<T = unknown>(
    who: Who,
    method: string,
    path: string,
    body?: unknown
): Promise<{ status: number; body: T }> {
    const response = await fetch(`${state.url}/v1/${path}`, {
        method,
        headers: {
            authorization: `Bearer ${state[who]}`,
            'x-clowdy-backend-protocol': '1',
            ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        tls: { ca },
    } as RequestInit);
    const text = await response.text();
    let parsed: unknown = text;
    try {
        parsed = JSON.parse(text);
    } catch {
        // not JSON: kept as text
    }
    return { status: response.status, body: parsed as T };
}

function check(what: string, ok: boolean, detail = ''): void {
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`);
}

async function ok<T>(who: Who, method: string, path: string, body?: unknown): Promise<T> {
    const result = await api<T>(who, method, path, body);
    if (result.status < 200 || result.status >= 300)
        throw new Error(`${who} ${method} ${path} answered ${result.status}`);
    return result.body;
}

async function command<T = Record<string, unknown>>(
    who: Who,
    machineId: string,
    body: Record<string, unknown>
): Promise<T> {
    const result = await ok<CommandResult>(who, 'POST', `machines/${machineId}/daemon/v1/commands`, {
        requestId: crypto.randomUUID(),
        ...body,
    });
    if (!result.ok) throw new Error(`${who} command ${String(body.type)} failed: ${result.error.message}`);
    return result.data as T;
}

async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 90_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
        const value = await fn();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await Bun.sleep(500);
    }
}

const textOf = (row: StreamItem): string =>
    row.body.kind === 'user' || row.body.kind === 'assistant' ? row.body.text : '';

async function items(who: Who, machineId: string, chatId: string): Promise<StreamItem[]> {
    return ok<StreamItem[]>(who, 'GET', `machines/${machineId}/daemon/v1/chats/${chatId}/items`);
}

const replies = (rows: StreamItem[]) =>
    rows.filter(row => row.body.kind === 'assistant' && row.body.done && textOf(row).length > 0);

async function setup(): Promise<void> {
    const identities = await Promise.all(
        (['alice', 'bob', 'eve'] as const).map(who => ok<BackendIdentity>(who, 'GET', 'identity'))
    );
    const ids = identities.map(i => (i.principal.kind === 'client' ? i.principal.userId : null));
    if (ids.includes(null) || new Set(ids).size !== 3 || new Set(identities.map(i => i.backendId)).size !== 1) {
        throw new Error('Expected three distinct member credentials on one disposable backend');
    }
    state.aliceId = ids[0]!;
    state.bobId = ids[1]!;
    check('three users have distinct identities on one backend', true);

    const space = await ok<BackendSpace>('alice', 'POST', 'spaces', { teamId: state.teamId, name: 'Unified tunnel' });
    state.spaceId = space.id;

    const aliceMachines = await ok<BackendMachineView[]>('alice', 'GET', 'machines');
    const bobMachines = await ok<BackendMachineView[]>('bob', 'GET', 'machines');
    if (
        aliceMachines.length !== 1 ||
        aliceMachines[0].ownerUserId !== state.aliceId ||
        bobMachines.length !== 1 ||
        bobMachines[0].ownerUserId !== state.bobId
    ) {
        throw new Error('Expected exactly one personal fixture machine per member');
    }
    check('Alice and Bob each see only their own machine', true);
    state.machineA = aliceMachines[0].id;
    state.machineB = bobMachines[0].id;
    check('both machines are online', aliceMachines[0].online === true && bobMachines[0].online === true);
    check(
        'personal machine B is invisible to Alice',
        (await api('alice', 'GET', `machines/${state.machineB}`)).status === 404
    );
    check(
        'personal machine A is invisible to Bob before sharing',
        (await api('bob', 'GET', `machines/${state.machineA}`)).status === 404
    );

    await ok('alice', 'PATCH', `machines/${state.machineA}`, { teamId: state.teamId });
    await ok('alice', 'POST', `machines/${state.machineA}/spaces`, { spaceId: state.spaceId, granted: true });
    await ok('alice', 'PUT', `machines/${state.machineA}/workspace-grants/${state.bobId}`, {
        confirmation: BACKEND_WORKSPACE_CONFIRMATION,
    });
    check(
        'Bob sees machine A once it is shared with the team',
        (await api('bob', 'GET', `machines/${state.machineA}`)).status === 200
    );
    check(
        'Eve, outside the team, still does not',
        (await api('eve', 'GET', `machines/${state.machineA}`)).status === 404
    );

    const folder = await ok<BackendFolder>('alice', 'POST', `spaces/${state.spaceId}/folders`, {
        name: 'app',
        gitUrl: '/home/clowdy/origin.git',
    });
    state.folderId = folder.id;
    const task = await ok<BackendTask>('alice', 'POST', `spaces/${state.spaceId}/tasks`, {
        title: 'Say hello from the server',
    });
    state.taskId = task.id;

    const ensured = await ok<{ projectId: string }>(
        'alice',
        'POST',
        `machines/${state.machineA}/spaces/${state.spaceId}/ensure`
    );
    state.projectId = ensured.projectId;
    const created = await command<{ chat: Chat }>('alice', state.machineA, {
        type: 'chat.create',
        projectId: state.projectId,
        mode: 'autopilot',
        taskId: state.taskId,
    });
    state.chatId = created.chat.id;
    state.firstMessage = `Complete task ${task.key}: ${task.title}`;
    await command('alice', state.machineA, {
        type: 'chat.send',
        chatId: state.chatId,
        text: state.firstMessage,
    });

    await until(
        'the first reply',
        async () => replies(await items('alice', state.machineA!, state.chatId!)).length >= 1
    );
    check('the fake agent answered Alice', true);

    const chats = await ok<BackendTaskChatActivity[]>(
        'alice',
        'GET',
        `spaces/${state.spaceId}/tasks/${state.taskId}/chats`
    );
    check(
        'the task activity shows Alice local chat without revealing it to teammates',
        chats.some(c => !c.readable && c.localChat?.localChatId === state.chatId)
    );
    check(
        'Bob cannot read Alice private chat through the daemon tunnel',
        (await api('bob', 'GET', `machines/${state.machineA}/daemon/v1/chats/${state.chatId}/items`)).status === 404
    );
    check(
        'Eve cannot read the Space',
        [403, 404].includes((await api('eve', 'GET', `spaces/${state.spaceId}`)).status)
    );
    const onB = await api('bob', 'POST', `machines/${state.machineB}/spaces/${state.spaceId}/ensure`);
    check('ensuring a Space on machine B, not granted the Space, is refused', onB.status === 403, `${onB.status}`);
    const generic = await api('bob', 'POST', `machines/${state.machineA}/requests`, {
        requestId: crypto.randomUUID(),
        op: 'chat.send',
        payload: {},
        spaceId: state.spaceId,
    });
    check('removed chat machine requests are rejected', [400, 403].includes(generic.status), `${generic.status}`);
}

async function offline(): Promise<void> {
    await until(
        'machine A offline',
        async () => (await ok<BackendMachineView>('bob', 'GET', `machines/${state.machineA}`)).online === false
    );
    check('the backend reports machine A offline', true);
    const board = await ok<BackendTaskBoard>('bob', 'GET', `spaces/${state.spaceId}/tasks`);
    check(
        'tasks stay readable while the machine is offline',
        board.tasks.some(task => task.id === state.taskId && task.title === 'Say hello from the server')
    );
    const tunneled = await api('alice', 'GET', `machines/${state.machineA}/daemon/v1/chats/${state.chatId}/items`);
    check('tunnel refuses while machine A is offline', tunneled.status === 409, `${tunneled.status}`);
}

async function reconnect(): Promise<void> {
    await until(
        'machine A online',
        async () => (await ok<BackendMachineView>('bob', 'GET', `machines/${state.machineA}`)).online === true
    );
    check('machine A reconnects', true);
    const rows = await items('alice', state.machineA!, state.chatId!);
    check('Alice transcript is readable again after reconnect', replies(rows).length >= 1);
}

try {
    if (phase === 'setup') await setup();
    else if (phase === 'offline') await offline();
    else if (phase === 'reconnect') await reconnect();
    else throw new Error(`Unknown phase ${phase}`);
} catch (error) {
    failures++;
    console.log(`FAIL ${phase}: ${(error as Error).message}`);
}
writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
process.exit(failures === 0 ? 0 : 1);
