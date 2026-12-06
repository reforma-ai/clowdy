import { FIXTURE_PROJECT_ID } from './fixtureData';
import { TransportError } from './transport';

import type { ServerFileProblem, ServerInfo, ServerList, ServerStatus, TerminalId } from '@clowdy/protocol';
import type { FixtureServerTerminal } from './fixtureTerminals';
import type { PlaceRef } from './transport';

/*
 * The preview servers of the fixture daemon: the two a project's `.clowdy/launch.json` lists in the examples of the plan (`buzz-api` on 3000 and `buzz-web` on 5280), for every place of
 * the fixture project, each with a state that Play and Stop move the way the daemon's do (`stopped`, then `starting`, then `running` after a moment) and that the page's address can
 * start somewhere else, so every state a surface draws can be looked at without a daemon.
 */

/**
 * The words the page's `&servers=` switch knows besides the states of a server: `none` leaves the project with no servers and no launch file, `problem` adds a launch file that cannot be
 * read, `silent` makes a server that starts `starting` say that nothing answers on its port, `links` adds two links (an entry with a `url` and no command) after the servers: one off this machine
 * and one on it whose port answers nothing, `commands` adds a command with no address (`bun install`) after the servers.
 */
const SWITCH_WORDS = ['none', 'problem', 'silent', 'links', 'commands'] as const;

const STATES = [
    'stopped',
    'starting',
    'running',
    'external',
    'failed',
    'finished',
    'invalid',
] as const satisfies readonly ServerStatus[];

/** What the page's address asks of the fixture's servers. */
export interface FixtureServersOptions {
    /** The state each server starts in, `buzz-api` first, then `buzz-web`; a server left out is `stopped`. */
    states?: readonly ServerStatus[];
    /** The project lists no server, and has no launch file. */
    none?: true;
    /** A launch file the daemon could not read is among the `problems` of the list. */
    problem?: true;
    /** A server that is `starting` when the place is first asked about has waited past the daemon's 30 seconds: its row says that nothing answers. */
    silent?: true;
    /** Two links follow the servers: the board of a tracker, and a Storybook on this machine that nothing answers for. */
    links?: true;
    /** A command with no port and no url follows the servers: it runs as soon as it is started, and its state is the third of `states`. */
    commands?: true;
    /** How long a server that was started takes to answer on its port; 1.2 seconds unless set. */
    startDelayMs?: number;
}

/**
 * The words of the page's `&servers=` switch, joined by commas: the state of `buzz-api` and then that of `buzz-web` (`stopped`, `starting`, `running`, `external`, `failed`, `invalid`;
 * `servers=running,failed` is one of each, `servers=running` leaves `buzz-web` stopped), and, anywhere in the list, `none` (no server at all), `problem` (a launch file the daemon could not read)
 * `silent` (a server that starts as `starting` says that nothing answers on its port), `links` (two links after the servers) and `commands` (a command with no address after the servers, its state the third word).
 * A word the switch does not know is left out.
 */
export function fixtureServersOptions(value: string): FixtureServersOptions {
    const words = value.split(',').map(word => word.trim());
    const states = words.flatMap(word => STATES.find(state => state === word) ?? []);
    const [none, problem, silent, links, commands] = SWITCH_WORDS.map(word => words.includes(word));

    return {
        ...(states.length > 0 && { states }),
        ...(none && { none: true as const }),
        ...(problem && { problem: true as const }),
        ...(silent && { silent: true as const }),
        ...(links && { links: true as const }),
        ...(commands && { commands: true as const }),
    };
}

/** What a server is, besides what it is doing. */
interface Entry {
    name: string;
    command: string;
    /** `null` for a command that names no address. */
    port: number | null;
}

const ENTRIES: readonly Entry[] = [
    { name: 'buzz-api', command: 'bun run --cwd apps/api dev', port: 3000 },
    { name: 'buzz-web', command: 'bun run --cwd apps/web dev', port: 5280 },
];

/** The command of the `commands` switch: it names no port and no url, so it is alive as soon as it is started. */
const COMMAND: Entry = { name: 'bun-install', command: 'bun install', port: null };

const FILE = '.clowdy/launch.json';

/** The links of the `links` switch: an address off this machine, and one on it that nothing answers for. */
const LINKS = [
    { name: 'Jira board', url: 'https://jira.example.com/boards/12', port: null, status: 'running' },
    { name: 'Storybook', url: 'http://localhost:6006', port: 6006, status: 'stopped' },
] as const;

/** The launch file the fixture folders have when they list servers, as a person writes it: comments allowed, the way `.claude/launch.json` of Claude Desktop is. */
const LAUNCH_FILE = `{
    "version": "0.0.1",
    "configurations": [
        // The API, on the port the web app calls
        { "name": "buzz-api", "runtimeExecutable": "bun", "runtimeArgs": ["run", "--cwd", "apps/api", "dev"], "port": 3000 },
        { "name": "buzz-web", "runtimeExecutable": "bun", "runtimeArgs": ["run", "--cwd", "apps/web", "dev"], "port": 5280 }
    ]
}
`;

/** What the daemon makes a terminal of the fixture's servers of. */
export interface FixtureServersHost {
    /** A terminal that holds a server's output, `exitCode` set for one that has ended. */
    openTerminal: (projectId: string, place: PlaceRef, terminal: FixtureServerTerminal) => TerminalId;
    closeTerminal: (id: TerminalId) => void;
}

/** What a server of a place is doing: its status and the terminal that holds its output. */
interface Running {
    status: ServerStatus;
    terminalId: TerminalId | null;
    /** The wait for the port to answer, while there is one. */
    answering?: ReturnType<typeof setTimeout>;
    /** A phrase the row says in place of the state's own, for as long as the server is as the page's address made it. */
    problem?: string;
}

const placeKey = (projectId: string, { folderId, workspaceId }: PlaceRef) => `${projectId}/${workspaceId ?? folderId}`;

/**
 * The one phrase that says why a row is `external`, `failed` or `invalid`. An `external` one is held by the server of this daemon in another place, the way the same example in a folder and in its
 * worktree is (`buzz-api` on 3000 in both).
 */
function problemOf(status: ServerStatus, name: string, port: number | null): string | null {
    if (status === 'external') return `Port ${port} is in use by ${name} in another folder`;
    if (status === 'failed') return 'Exited with code 1';
    if (status === 'invalid') return 'No command: set runtimeExecutable or program';

    return null;
}

/** The servers of the fixture daemon, kept per place, as a place that was asked about first. */
export class FixtureServers {
    readonly #places = new Map<string, Running[]>();

    constructor(
        private readonly host: FixtureServersHost,
        private readonly options: FixtureServersOptions = {}
    ) {}

    /** The launch file the fixture folders of `projectId` have: what the Files tab opens for Add server, and nothing for a project with no servers (so Add server makes the file). */
    launchFile(projectId: string): string | undefined {
        return this.#lists(projectId) ? LAUNCH_FILE : undefined;
    }

    list(projectId: string, place: PlaceRef): ServerList {
        const problems: ServerFileProblem[] = this.options.problem
            ? [{ file: '.claude/launch.json', problem: 'Not valid JSON: Unexpected token } at line 6' }]
            : [];

        if (!this.#lists(projectId)) return { servers: [], problems };

        const servers = this.#of(projectId, place).map((running, index) => this.#row(index, running));

        return { servers: [...servers, ...(this.options.links ? LINKS.map(link => this.#link(link)) : [])], problems };
    }

    start(projectId: string, place: PlaceRef, name: string): ServerInfo {
        const [index, running] = this.#find(projectId, place, name);
        const entry = this.#entries()[index];

        if (running.status === 'external')
            throw new TransportError(`Port ${entry.port} is already in use`, 409, undefined, {
                reason: 'external',
                port: entry.port,
            });

        if (running.status === 'invalid') throw new TransportError(problemOf('invalid', name, entry.port) ?? '', 400);

        if (running.status === 'starting' || running.status === 'running') return this.#row(index, running);

        // A server that failed starts over: what it left is of no use now.
        if (running.terminalId) this.host.closeTerminal(running.terminalId);

        running.status = 'starting';
        running.problem = undefined;
        running.terminalId = this.host.openTerminal(projectId, place, { name: entry.name, command: entry.command });

        // With no port to wait for, a process that is alive is running.
        if (entry.port === null) {
            running.status = 'running';

            return this.#row(index, running);
        }

        running.answering = setTimeout(() => {
            running.answering = undefined;

            if (running.status === 'starting') running.status = 'running';
        }, this.options.startDelayMs ?? 1200);

        return this.#row(index, running);
    }

    stop(projectId: string, place: PlaceRef, name: string): ServerInfo {
        const [index, running] = this.#find(projectId, place, name);
        const { port } = this.#entries()[index];

        if (running.status === 'external')
            throw new TransportError(
                `The program on port ${port} was not started here, so it is not stopped here`,
                409,
                undefined,
                { reason: 'external', port }
            );

        if (running.status === 'invalid') return this.#row(index, running);

        clearTimeout(running.answering);
        running.answering = undefined;

        if (running.terminalId) this.host.closeTerminal(running.terminalId);

        running.terminalId = null;
        running.status = 'stopped';
        running.problem = undefined;

        return this.#row(index, running);
    }

    #lists(projectId: string): boolean {
        return projectId === FIXTURE_PROJECT_ID && !this.options.none;
    }

    /** The entries that run: the two servers, and the command when the page asks for it. */
    #entries(): readonly Entry[] {
        return this.options.commands ? [...ENTRIES, COMMAND] : ENTRIES;
    }

    #find(projectId: string, place: PlaceRef, name: string): [number, Running] {
        const index = this.#entries().findIndex(entry => entry.name === name);

        if (!this.#lists(projectId) || index === -1)
            throw new TransportError(`Server ${name} does not exist`, 404, undefined, { reason: 'unlisted' });

        return [index, this.#of(projectId, place)[index]];
    }

    /** What the servers of a place are doing: made when the place is first asked about, from the states the page's address names. */
    #of(projectId: string, place: PlaceRef): Running[] {
        const key = placeKey(projectId, place);
        let running = this.#places.get(key);

        if (!running) {
            running = this.#entries().map(({ name, command, port }, index) => {
                const status = this.options.states?.[index] ?? 'stopped';
                const has =
                    status === 'starting' || status === 'running' || status === 'failed' || status === 'finished';

                return {
                    status,
                    ...(status === 'starting' &&
                        this.options.silent &&
                        port !== null && { problem: `Not answering on port ${port} yet` }),
                    terminalId: has
                        ? this.host.openTerminal(projectId, place, {
                              name,
                              command,
                              ...(status === 'failed' && { exitCode: 1 }),
                              ...(status === 'finished' && { exitCode: 0 }),
                          })
                        : null,
                };
            });
            this.#places.set(key, running);
        }

        return running;
    }

    #link({ name, url, port, status }: (typeof LINKS)[number]): ServerInfo {
        return {
            name,
            command: '',
            cwd: '',
            port,
            url,
            file: FILE,
            status,
            problem: null,
            terminalId: null,
            kind: 'link',
            changed: false,
        };
    }

    #row(index: number, { status, terminalId, problem }: Running): ServerInfo {
        const { name, command, port } = this.#entries()[index];

        return {
            name,
            // An entry that cannot run has no command to show.
            command: status === 'invalid' ? '' : command,
            cwd: '',
            port,
            url: port === null ? null : `http://localhost:${port}`,
            file: FILE,
            status,
            problem: problem ?? problemOf(status, name, port),
            terminalId,
            kind: 'server',
            changed: false,
        };
    }
}
