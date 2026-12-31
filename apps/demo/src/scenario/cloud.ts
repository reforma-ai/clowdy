/** What the account has: organizations with their Spaces, devices, and the task boards. */

import { DEFAULT_STATUSES } from '@clowdy/app/daemon/fixtureData';

import { ago, NOW } from './build';
import { LAUNCH_CHAT, ORBIT, ORBIT_MINI, ORBIT_SERVER } from './orbit';

import type { BackendMachineView, BackendTask } from '@clowdy/protocol';
import type { DemoBoard, DemoCloud } from '../runtime/demoBackends';

const BACKEND = 'backend_cloud';
const ALEX = 'user_alex';
const MIA = 'user_mia';
const SAM = 'user_sam';
const NORTHWIND = 'org_northwind';
const OPEN_SOURCE = 'org_open';
const REFORMA_TEAM = 'org_reforma';

export const SERVER = 'machine_server';
export const MINI = 'machine_mini';
export const PC = 'machine_pc';

export const LINKS = {
    reforma: { backendId: BACKEND, spaceId: 'space_reforma' },
    orbit: { backendId: BACKEND, spaceId: 'space_orbit' },
    store: { backendId: BACKEND, spaceId: 'space_store' },
    tidepool: { backendId: BACKEND, spaceId: 'space_tidepool' },
};

const machine = (
    id: string,
    name: string,
    platform: BackendMachineView['platform'],
    rest: Partial<BackendMachineView> = {}
): BackendMachineView => ({
    id,
    name,
    ownerUserId: ALEX,
    ownerName: 'Alex Rivera',
    platform,
    arch: platform === 'darwin' ? 'arm64' : 'x64',
    capabilities: null,
    online: true,
    lastSeenAt: NOW,
    workspace: { access: 'owner' },
    controllerRequired: true,
    ...rest,
});

type TaskSpec = [number: number, title: string, statusId: string, rest?: Partial<BackendTask>];

function board(spaceId: string, prefix: string, specs: TaskSpec[], rest: Partial<DemoBoard> = {}): DemoBoard {
    const id = (key: string) => `${spaceId}-${key}`;

    return {
        prefix,
        statuses: DEFAULT_STATUSES,
        labels: [
            { id: 'lbl-blocked', name: 'Blocked', color: '#eb5757' },
            { id: 'lbl-ui', name: 'Interface', color: '#5e6ad2' },
            { id: 'lbl-api', name: 'API', color: '#26b5ce' },
            { id: 'lbl-bug', name: 'Bug', color: '#f2994a' },
            { id: 'lbl-growth', name: 'Growth', color: '#4cb782' },
        ] as DemoBoard['labels'],
        tasks: specs.map(([number, title, statusId, more = {}], index) => ({
            id: id(`${number}`),
            backendId: BACKEND,
            spaceId,
            number,
            key: `${prefix}-${number}`,
            title,
            description: '',
            statusId,
            labelIds: [],
            references: [],
            assigneeUserId: null,
            createdBy: { kind: 'user' as const, userId: ALEX },
            createdAt: ago(60 * 24 * (index + 2)),
            updatedAt: ago(12 * (index + 1)),
            closedAt: ['done', 'canceled'].includes(statusId) ? ago(60 * (index + 1)) : null,
            archivedAt: null,
            revision: 1,
            claim: null,
            locations: [],
            ...more,
            parentId: more.parentId ? id(more.parentId) : null,
            dependsOn: (more.dependsOn ?? []).map(id),
        })),
        comments: [],
        chatTasks: {},
        ...rest,
    };
}

const ORBIT_BOARD = board(
    LINKS.orbit.spaceId,
    'ORB',
    [
        [
            41,
            'New dashboard',
            'active',
            {
                priority: 'high',
                labelIds: ['lbl-ui'],
                assigneeUserId: ALEX,
                description:
                    'People open the dashboard and see how the week went in under a second.\n\n- [x] Metrics with a period\n- [x] Tiles and charts\n- [ ] Tests\n- [ ] Check in the browser',
            },
        ],
        [42, 'Metrics API with periods', 'done', { parentId: '41', labelIds: ['lbl-api'], assigneeUserId: ALEX }],
        [43, 'Tiles and charts', 'done', { parentId: '41', labelIds: ['lbl-ui'], assigneeUserId: ALEX }],
        [
            44,
            'Tests and a check in the browser',
            'active',
            { parentId: '41', dependsOn: ['42', '43'], assigneeUserId: ALEX },
        ],
        [
            45,
            'Saved views for reports',
            'active',
            { priority: 'medium', labelIds: ['lbl-ui'], assigneeUserId: ALEX, estimate: 'm' },
        ],
        [
            46,
            'Sign in with SSO',
            'review',
            {
                priority: 'urgent',
                labelIds: ['lbl-api', 'lbl-growth'],
                assigneeUserId: ALEX,
                description: 'The first thing every large team asks for. Okta, Entra and Google.',
            },
        ],
        [47, 'Cache slow queries', 'review', { labelIds: ['lbl-api'], assigneeUserId: SAM }],
        [48, 'Reports start on the wrong day', 'done', { labelIds: ['lbl-bug'], priority: 'high' }],
        [
            49,
            'Pricing page',
            'todo',
            {
                labelIds: ['lbl-growth', 'lbl-blocked'],
                assigneeUserId: ALEX,
                description: 'Waits for the choice of a layout.',
            },
        ],
        [50, 'Import old data from CSV', 'todo', { priority: 'medium', labelIds: ['lbl-api'], estimate: 'l' }],
        [51, 'Upgrade the database', 'active', { labelIds: ['lbl-api'], assigneeUserId: SAM }],
        [52, 'Weekly report by email', 'todo', { priority: 'low', labelIds: ['lbl-growth'], assigneeUserId: MIA }],
        [53, 'Dark theme for charts', 'backlog', { labelIds: ['lbl-ui'] }],
        [54, 'Compare two periods in one chart', 'backlog', { dependsOn: ['41'], labelIds: ['lbl-ui'] }],
        [55, 'Export as a spreadsheet', 'canceled'],
    ],
    {
        chatTasks: {
            [LAUNCH_CHAT]: ['ORB-41', 'ORB-42', 'ORB-43', 'ORB-44'],
            cht_views: ['ORB-45'],
            cht_sso: ['ORB-46'],
            cht_cache: ['ORB-47'],
            cht_timezone: ['ORB-48'],
            cht_pricing: ['ORB-49'],
            cht_import: ['ORB-50'],
            cht_postgres: ['ORB-51'],
        },
        comments: [
            {
                id: 'cmt-1',
                taskId: `${LINKS.orbit.spaceId}-46`,
                author: { kind: 'user', userId: MIA },
                body: 'Harbor Labs asked for this again today. They use Okta.',
                createdAt: ago(60 * 5),
            },
            {
                id: 'cmt-2',
                taskId: `${LINKS.orbit.spaceId}-41`,
                author: { kind: 'user', userId: SAM },
                body: 'Please keep the numbers readable on a phone.',
                createdAt: ago(60 * 3),
            },
        ],
    }
);

export const CLOUD: DemoCloud = {
    connection: {
        id: 'cloud',
        kind: 'remote',
        builtin: true,
        name: 'Clowdy Cloud',
        url: 'https://cloud.clowdy.app',
        backendId: BACKEND,
        user: { id: ALEX, name: 'Alex Rivera', email: 'alex@northwind.example' },
        ca: null,
        status: 'connected',
    } as DemoCloud['connection'],
    organizations: [
        { id: REFORMA_TEAM, name: 'Reforma', role: 'admin', shortId: 'reforma' },
        { id: NORTHWIND, name: 'Northwind', role: 'admin', shortId: 'northwind' },
        { id: OPEN_SOURCE, name: 'Open source', role: 'admin', shortId: 'open-source' },
    ],
    spaces: [
        { id: LINKS.reforma.spaceId, teamId: REFORMA_TEAM, name: 'Reforma', position: 0 },
        { id: LINKS.orbit.spaceId, teamId: NORTHWIND, name: 'Orbit', position: 1 },
        { id: LINKS.store.spaceId, teamId: NORTHWIND, name: 'Storefront', position: 2 },
        { id: LINKS.tidepool.spaceId, teamId: OPEN_SOURCE, name: 'Tidepool', position: 1 },
    ],
    folders: [
        {
            id: 'bf_reforma',
            spaceId: LINKS.reforma.spaceId,
            name: 'reforma',
            git: { url: 'git@github.com:reforma-ai/reforma.git' },
        },
        {
            id: 'bf_orbit',
            spaceId: LINKS.orbit.spaceId,
            name: 'orbit',
            git: { url: 'git@github.com:northwind/orbit.git' },
        },
        {
            id: 'bf_ios',
            spaceId: LINKS.orbit.spaceId,
            name: 'orbit-ios',
            git: { url: 'git@github.com:northwind/orbit-ios.git' },
        },
        {
            id: 'bf_shop',
            spaceId: LINKS.store.spaceId,
            name: 'storefront',
            git: { url: 'git@gitlab.com:northwind/storefront.git' },
        },
        {
            id: 'bf_tide',
            spaceId: LINKS.tidepool.spaceId,
            name: 'tidepool',
            git: { url: 'git@github.com:alexrivera/tidepool.git' },
        },
    ],
    machines: [
        machine(SERVER, 'Build server', 'linux', {
            capabilities: { version: '0.1.18', distro: 'ubuntu' } as BackendMachineView['capabilities'],
        }),
        machine(MINI, 'Mac mini', 'darwin', {
            capabilities: { version: '0.1.18' } as BackendMachineView['capabilities'],
        }),
        machine(PC, 'Studio PC', 'windows', { online: false, lastSeenAt: ago(60 * 14) }),
    ],
    people: [
        { id: ALEX, name: 'Alex Rivera', email: 'alex@northwind.example' },
        { id: MIA, name: 'Mia Chen', email: 'mia@northwind.example' },
        { id: SAM, name: 'Sam Okafor', email: 'sam@northwind.example' },
    ],
    boards: {
        [LINKS.reforma.spaceId]: board(LINKS.reforma.spaceId, 'REF', []),
        [LINKS.orbit.spaceId]: ORBIT_BOARD,
        [LINKS.store.spaceId]: board(
            LINKS.store.spaceId,
            'SHOP',
            [
                [
                    12,
                    'Checkout on one page',
                    'active',
                    { priority: 'high', labelIds: ['lbl-ui'], assigneeUserId: ALEX },
                ],
                [13, 'Cart shows the wrong total', 'review', { labelIds: ['lbl-bug'], assigneeUserId: ALEX }],
                [14, 'Illustrations for the new products', 'active', { labelIds: ['lbl-ui'] }],
                [15, 'New key for the supplier', 'todo', { labelIds: ['lbl-blocked'], assigneeUserId: MIA }],
            ],
            {
                chatTasks: {
                    cht_checkout: ['SHOP-12'],
                    cht_cart: ['SHOP-13'],
                    cht_art: ['SHOP-14'],
                    cht_catalog: ['SHOP-15'],
                },
            }
        ),
        [LINKS.tidepool.spaceId]: board(
            LINKS.tidepool.spaceId,
            'TIDE',
            [
                [20, 'Release 2.0', 'active', { priority: 'high' }],
                [21, 'Crash when a file is renamed twice', 'todo', { labelIds: ['lbl-bug'], priority: 'urgent' }],
                [22, 'Quiet mode', 'backlog'],
            ],
            { chatTasks: { cht_release: ['TIDE-20'] } }
        ),
    },
    projects: {
        [`${SERVER}/${LINKS.orbit.spaceId}`]: ORBIT_SERVER,
        [`${MINI}/${LINKS.orbit.spaceId}`]: ORBIT_MINI,
    },
};

export const START = { projectId: ORBIT, chatId: LAUNCH_CHAT };
