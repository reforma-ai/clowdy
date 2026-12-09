/**
 * A thin client of the collaboration backend: HTTPS calls with member credentials, no daemon on this side. Run only against disposable
 * fixtures; stop machine A after setup and start it after offline:
 *
 *   bun thin-client.ts setup <state.json>     Space, machine sharing and grant, folder, task, a team chat with a fake agent, a second
 *                                             user's continuation, and the denials
 *   bun thin-client.ts offline <state.json>   machine A is stopped: history and tasks stay readable, a new message waits
 *   bun thin-client.ts reconnect <state.json> machine A is back: the waiting message runs once, nothing is duplicated
 *
 * The state file starts with `{ url, ca, teamId, alice, bob, eve }` (credentials of the three users) and gains the IDs it makes.
 * Create it in a private disposable folder; tokens are never printed.
 */
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';

import type {
    BackendChat,
    BackendChatCommand,
    BackendChatItem,
    BackendFolder,
    BackendIdentity,
    BackendMachineView,
    BackendSpace,
    BackendTask,
    BackendTaskBoard,
    BackendTaskDetail,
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
    taskId?: string;
    chatId?: string;
    pendingCommand?: string;
    usersBeforeOffline?: number;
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

async function until<T>(what: string, check: () => Promise<T | undefined | false>, ms = 90_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await Bun.sleep(500);
    }
}

const textOf = (row: BackendChatItem): string => {
    const body = row.item?.body;
    return body?.kind === 'user' || body?.kind === 'assistant' ? body.text : '';
};

async function items(who: Who) {
    return (
        await ok<{ seq: number; items: BackendChatItem[] }>(
            who,
            'GET',
            `spaces/${state.spaceId}/chats/${state.chatId}/items`
        )
    ).items;
}

const users = (rows: BackendChatItem[]) =>
    rows.filter(row => row.item?.body.kind === 'user' && row.actorUserId !== null);
const replies = (rows: BackendChatItem[]) =>
    rows.filter(row => row.item?.body.kind === 'assistant' && row.item.body.done && textOf(row).length > 0);

async function command(who: Who, id: string) {
    const detail = await ok<{ commands: BackendChatCommand[] }>(
        who,
        'GET',
        `spaces/${state.spaceId}/chats/${state.chatId}`
    );
    return detail.commands.find(command => command.id === id);
}

async function settled(who: Who, id: string) {
    return until(`command ${id}`, async () => {
        const found = await command(who, id);
        return found && ['completed', 'failed', 'expired'].includes(found.state) ? found : undefined;
    });
}

async function waitForTurn(who: Who): Promise<void> {
    await until('the chat turn to finish', async () => {
        const { chat } = await ok<{ chat: BackendChat }>(who, 'GET', `spaces/${state.spaceId}/chats/${state.chatId}`);
        if (['failed', 'cancelled', 'interrupted'].includes(chat.runStatus ?? '')) {
            throw new Error(`The turn ended as ${chat.runStatus}`);
        }
        return chat.runStatus === 'succeeded';
    });
}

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

    const space = await ok<BackendSpace>('alice', 'POST', 'spaces', { teamId: state.teamId, name: 'Stage nine' });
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

    state.firstMessage = `Complete task ${task.key}: ${task.title}`;
    const created = await ok<{ chat: BackendChat; command: BackendChatCommand }>(
        'alice',
        'POST',
        `spaces/${state.spaceId}/chats`,
        {
            commandId: crypto.randomUUID(),
            machineId: state.machineA,
            gitIdentities: { [state.folderId!]: 'personal' },
            visibility: 'team',
            mode: 'autopilot',
            taskId: state.taskId,
            // The fake engine recognizes this explicit bound-task prompt; it does not recognize the backend's default wording.
            text: state.firstMessage,
        }
    );
    state.chatId = created.chat.id;
    const creation = await settled('alice', created.command.id);
    check(
        'the chat is made on machine A',
        creation.state === 'completed' && created.chat.machineId === state.machineA,
        creation.error ?? creation.state
    );
    const detail = await ok<BackendTaskDetail>('alice', 'GET', `spaces/${state.spaceId}/tasks/${state.taskId}`);
    check(
        'the task start is claimed by the chat',
        detail.task.claim?.state === 'accepted' &&
            detail.task.claim.chatId === state.chatId &&
            detail.task.claim.machineId === state.machineA
    );

    await waitForTurn('alice');
    await until('the first reply', async () => replies(await items('alice')).length >= 1);
    check('the fake agent answered Alice', true);

    const sent = await ok<BackendChatCommand>('bob', 'POST', `spaces/${state.spaceId}/chats/${state.chatId}/messages`, {
        commandId: crypto.randomUUID(),
        text: 'Bob continues',
    });
    const continuation = await settled('bob', sent.id);
    check(
        'Bob continues the team chat on machine A',
        continuation.state === 'completed',
        continuation.error ?? continuation.state
    );
    const rows = await until('Bob’s continuation and a new reply', async () => {
        const all = await items('bob');
        const message = users(all).find(row => textOf(row) === 'Bob continues');
        return message && replies(all).some(row => row.seq > message.seq) && all;
    });
    await waitForTurn('bob');
    const bobRow = users(rows).find(row => textOf(row) === 'Bob continues');
    check('the transcript records Bob as the author of his message', bobRow?.actorUserId === state.bobId);

    check(
        'Eve cannot read the Space',
        [403, 404].includes((await api('eve', 'GET', `spaces/${state.spaceId}`)).status)
    );
    check(
        'Eve cannot read the chat',
        [403, 404].includes((await api('eve', 'GET', `spaces/${state.spaceId}/chats/${state.chatId}/items`)).status)
    );
    const onB = await api('bob', 'POST', `spaces/${state.spaceId}/chats`, {
        commandId: crypto.randomUUID(),
        machineId: state.machineB,
        gitIdentities: { [state.folderId!]: 'personal' },
        text: 'On a machine without the Space',
    });
    check('a chat on machine B, not granted the Space, is refused', onB.status === 403, `${onB.status}`);
    const personalOnA = await api('bob', 'POST', `spaces/${state.spaceId}/chats`, {
        commandId: crypto.randomUUID(),
        machineId: state.machineA,
        gitIdentities: { [state.folderId!]: 'personal' },
        text: 'Personal Git identity on Alice machine',
    });
    check(
        'Bob cannot use a personal Git identity on Alice machine',
        personalOnA.status === 403,
        `${personalOnA.status}`
    );
    const generic = await api('bob', 'POST', `machines/${state.machineA}/requests`, {
        requestId: crypto.randomUUID(),
        op: 'chat.send',
        payload: {},
        spaceId: state.spaceId,
    });
    check('chat operations cannot be sent as generic machine requests', generic.status === 403, `${generic.status}`);
}

async function offline(): Promise<void> {
    await until(
        'machine A offline',
        async () => (await ok<BackendMachineView>('bob', 'GET', `machines/${state.machineA}`)).online === false
    );
    check('the backend reports machine A offline', true);
    const rows = await items('bob');
    state.usersBeforeOffline = users(rows).length;
    const alice = users(rows).find(row => textOf(row) === state.firstMessage && row.actorUserId === state.aliceId);
    const bob = users(rows).find(row => textOf(row) === 'Bob continues' && row.actorUserId === state.bobId);
    check(
        'history stays readable while the machine is offline',
        !!alice && !!bob && replies(rows).some(row => row.seq > bob.seq)
    );
    const board = await ok<BackendTaskBoard>('bob', 'GET', `spaces/${state.spaceId}/tasks`);
    check(
        'tasks stay readable while the machine is offline',
        board.tasks.some(task => task.id === state.taskId && task.title === 'Say hello from the server')
    );
    const sent = await ok<BackendChatCommand>('bob', 'POST', `spaces/${state.spaceId}/chats/${state.chatId}/messages`, {
        commandId: crypto.randomUUID(),
        text: 'Sent while the machine is down',
    });
    state.pendingCommand = sent.id;
    await Bun.sleep(2000);
    const waiting = await command('bob', sent.id);
    check('a message to an offline machine waits as pending', waiting?.state === 'pending', waiting?.state);
}

async function reconnect(): Promise<void> {
    await until(
        'machine A online',
        async () => (await ok<BackendMachineView>('bob', 'GET', `machines/${state.machineA}`)).online === true
    );
    check('machine A reconnects', true);
    const done = await settled('bob', state.pendingCommand!);
    check('the waiting message is delivered after reconnect', done.state === 'completed', done.error ?? done.state);
    await until('the reply after reconnect', async () => {
        const all = await items('alice');
        const message = users(all).find(row => textOf(row) === 'Sent while the machine is down');
        return message && replies(all).some(row => row.seq > message.seq) && all;
    });
    await waitForTurn('bob');
    const rows = await items('alice');
    const texts = users(rows).map(row => textOf(row));
    check(
        'each message appears once in the transcript',
        texts.length === (state.usersBeforeOffline ?? -1) + 1 &&
            texts.filter(text => text === state.firstMessage).length === 1 &&
            texts.filter(text => text === 'Sent while the machine is down').length === 1 &&
            texts.filter(text => text === 'Bob continues').length === 1 &&
            users(rows).some(
                row => textOf(row) === 'Sent while the machine is down' && row.actorUserId === state.bobId
            ),
        texts.join(' | ')
    );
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
