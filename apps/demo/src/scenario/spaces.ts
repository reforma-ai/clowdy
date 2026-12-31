/** The other Spaces: a shop on GitLab, an open source tool, and the person's own. */

import { headOf } from '../runtime/checkout';
import checkout from './answers/checkout.md?raw';
import lisbon from './answers/lisbon.md?raw';
import triage from './answers/triage.md?raw';
import {
    ago,
    bash,
    ciJobs,
    commit,
    type DeviceBuilder,
    edit,
    grep,
    NOW,
    prepared,
    read,
    says,
    thinks,
    tool,
    user,
    worktree,
} from './build';
import { CART_FILES, SHOP_FILES } from './code';
import { HOME_ICON, STORE_ICON, TIDE_ICON } from './icons';

import type { GitPullRequest } from '@clowdy/protocol';
import type { DemoCheckout } from '../runtime/checkout';

type Link = { backendId: string; spaceId: string };

export const STORE = 'prj_store';
export const TIDEPOOL = 'prj_tidepool';
export const PERSONAL = 'prj_personal';

const image = (id: string) => ({ id, mimeType: 'image/png' as const });

/* Storefront */

const SHOP = 'fld_shop';
const SHOP_PATH = '/Users/alex/code/storefront';
const CART_TREE = worktree('wks_cart', SHOP, '/Users/alex/.clowdy/worktrees/storefront/cart-total', 'cart-total');

const SHOP_HISTORY = [
    commit(60 * 7, 'feat(catalog): filter by color', [], 'mia'),
    commit(60 * 30, 'fix(search): keep the words after going back', [], 'sam'),
];
const cart: DemoCheckout = {
    branch: 'cart-total',
    commits: [commit(105, 'fix(cart): count the total in cents', CART_FILES)],
    history: SHOP_HISTORY,
    uncommitted: [],
    unpushed: 0,
};
const CART_MR: GitPullRequest = {
    number: 87,
    title: 'fix(cart): count the total in cents',
    url: 'https://gitlab.com/northwind/storefront/-/merge_requests/87',
    state: 'open',
    base: 'main',
    head: 'cart-total',
    headCommit: headOf(cart),
    updatedAt: ago(98),
    reviewDecision: 'approved',
    mergeability: 'mergeable',
    checks: { state: 'passing', passing: 4, failing: 0, pending: 0, skipped: 0 },
};

Object.assign(cart, { pullRequest: CART_MR });

const SHOTS = 'demo-shot';
const ART = 'demo-art';

export function addStorefront(computer: DeviceBuilder, link: Link): void {
    computer.space(
        { id: STORE, name: 'Storefront', taskPrefix: 'SHOP', position: 2, folders: [{ id: SHOP, path: SHOP_PATH }] },
        link
    );
    computer.repository(
        SHOP_PATH,
        'git@gitlab.com:northwind/storefront.git',
        { branch: 'main', commits: [], history: SHOP_HISTORY, uncommitted: [], behind: 2, unpushed: 0 },
        {
            worktrees: [{ path: CART_TREE.path, checkout: cart }],
            files: SHOP_FILES,
            icon: STORE_ICON,
            servers: [{ name: 'shop', command: 'bun run dev', port: 3000, running: true }],
        }
    );
    computer.device.pages['3000'] = 'images/cart-after.svg';
    Object.assign(computer.device.images, {
        [`${SHOTS}-before`]: 'images/cart-before.svg',
        [`${SHOTS}-after`]: 'images/cart-after.svg',
        [`${ART}-mug`]: 'images/mug.svg',
        [`${ART}-tree`]: 'images/tree.svg',
        [`${ART}-lamp`]: 'images/lamp.svg',
        [`${ART}-blanket`]: 'images/blanket.svg',
    });

    computer.chat({
        id: 'cht_checkout',
        projectId: STORE,
        folderId: SHOP,
        title: 'Redesign the checkout',
        engine: 'claude',
        model: 'fable',
        effort: 'high',
        status: 'succeeded',
        entries: [
            [26, user('Our checkout has four steps and people leave. Draw me something better, I want to click it.')],
            [25.5, read('src/checkout/Checkout.vue')],
            [
                25,
                thinks(
                    11,
                    'The steps only exist because the address form is long. With an address search it is two fields, and everything fits on one page.'
                ),
            ],
            [23, says(checkout)],
        ],
    });
    computer.chat({
        id: 'cht_art',
        projectId: STORE,
        folderId: SHOP,
        title: 'Illustrations for the catalog',
        engine: 'codex',
        model: 'gpt-6.2-sol',
        effort: 'medium',
        status: 'succeeded',
        unread: true,
        entries: [
            [58, user('Draw the four new products for the catalog. Flat, warm, one style for all.')],
            [
                56,
                tool(
                    'image_generation',
                    {
                        prompt: 'Flat illustrations of a clay mug, an olive tree, a desk lamp and a wool blanket, warm colors, one style',
                        count: 4,
                        provider: 'codex',
                        providerName: 'Codex',
                    },
                    { images: ['mug', 'tree', 'lamp', 'blanket'].map(name => image(`${ART}-${name}`)) }
                ),
            ],
            [
                55,
                says(
                    'Four illustrations in one palette. Tell me which ones to keep, or what to change, and I’ll add them to the catalog.'
                ),
            ],
        ],
    });
    computer.chat({
        id: 'cht_cart',
        projectId: STORE,
        workspace: CART_TREE,
        title: 'Cart shows the wrong total',
        engine: 'claude',
        model: 'sonnet',
        effort: 'medium',
        status: 'succeeded',
        pullRequests: [CART_MR],
        ci: [
            {
                id: 'ci_cart',
                kind: 'checks',
                url: CART_MR.url,
                title: `!87 ${CART_MR.title}`,
                state: 'passed',
                startedAt: ago(102),
                finishedAt: ago(98),
                jobs: ciJobs(ago(102), [
                    { name: 'test', state: 'passed', seconds: 84 },
                    { name: 'build', state: 'passed', seconds: 121 },
                    { name: 'review-app', state: 'passed', from: 122, seconds: 60 },
                ]).map(job => ({ ...job, steps: [] })),
            },
        ],
        entries: [
            [122, user('With a coupon the cart shows $75.60000000000001. Look at it in the browser and fix it.')],
            [121.9, prepared(CART_TREE, `${SHOP_HISTORY[0]!.shortSha} ${SHOP_HISTORY[0]!.subject}`)],
            [
                120,
                tool(
                    'browser',
                    {
                        title: 'Open the cart with a coupon',
                        code: "await tab.goto('http://localhost:3000/cart?coupon=WARM10')",
                        url: 'http://localhost:3000/cart?coupon=WARM10',
                        pageTitle: 'Cart | Northwind',
                        operations: ['navigate', 'read'],
                    },
                    { images: [image(`${SHOTS}-before`)] }
                ),
            ],
            [118, grep('cartTotal', 'src', 'src/cart/total.ts:1\nsrc/cart/useCart.ts:12')],
            [
                110,
                edit(
                    'src/cart/total.ts',
                    'return coupon ? total * (1 - coupon.percent) : total;',
                    'return coupon ? Math.round(total * (100 - coupon.percent) / 100) : total;'
                ),
            ],
            [
                106,
                tool(
                    'browser',
                    {
                        title: 'Check the total again',
                        code: 'await tab.reload()',
                        url: 'http://localhost:3000/cart?coupon=WARM10',
                        pageTitle: 'Cart | Northwind',
                        operations: ['navigate', 'read'],
                    },
                    { images: [image(`${SHOTS}-after`)] }
                ),
            ],
            [
                103,
                says(
                    `The total is **$75.60** now. The cart counts in cents, so a fraction can’t appear again. The merge request is [!87](${CART_MR.url}).`
                ),
            ],
        ],
    });
    computer.chat({
        id: 'cht_catalog',
        projectId: STORE,
        folderId: SHOP,
        title: 'Import the supplier catalog',
        engine: 'codex',
        model: 'gpt-6.2-sol',
        status: 'failed',
        run: { error: 'The supplier refused the key: 401 Unauthorized' },
        entries: [
            [190, user('Import the new catalog from the supplier.')],
            [
                189,
                bash('bun scripts/import.ts --supplier oak', 'Import the catalog', undefined, {
                    state: 'error',
                    error: 'GET https://api.oak.example/v2/products\n401 Unauthorized: the key has expired',
                }),
            ],
            [188, { kind: 'error', text: 'The supplier refused the key: 401 Unauthorized' }],
        ],
    });
}

/* Tidepool */

const TIDE = 'fld_tidepool';
const TIDE_PATH = '/Users/alex/code/tidepool';
const TIDE_HISTORY = [
    commit(14, 'Release 2.0.0', []),
    commit(60 * 3, 'feat(watch): follow several folders', []),
    commit(60 * 26, 'docs: explain the new config', [], 'sam'),
];
const releaseStart = NOW - 7 * 60_000;
export const RELEASE_CHAT = 'cht_release';
export const RELEASE_CI = 'ci_release';

export function addTidepool(computer: DeviceBuilder, link: Link): void {
    computer.space(
        { id: TIDEPOOL, name: 'Tidepool', taskPrefix: 'TIDE', position: 3, folders: [{ id: TIDE, path: TIDE_PATH }] },
        link
    );
    computer.repository(
        TIDE_PATH,
        'git@github.com:alexrivera/tidepool.git',
        { branch: 'main', commits: [], history: TIDE_HISTORY, uncommitted: [], unpushed: 0 },
        {
            files: {
                'README.md': '# Tidepool\n\nRebuilds only what changed.\n',
                'src/watcher.rs': 'pub struct Watcher {\n    seen: HashMap<PathBuf, SystemTime>,\n}\n',
            },
            icon: TIDE_ICON,
        }
    );
    computer.chat({
        id: RELEASE_CHAT,
        projectId: TIDEPOOL,
        folderId: TIDE,
        title: 'Release 2.0',
        engine: 'claude',
        model: 'opus',
        effort: 'medium',
        status: 'succeeded',
        ci: [
            {
                id: RELEASE_CI,
                kind: 'run',
                url: 'https://github.com/alexrivera/tidepool/actions/runs/20',
                title: 'Release 2.0.0',
                state: 'running',
                startedAt: releaseStart,
                jobs: ciJobs(releaseStart, [
                    { name: 'test', state: 'passed', seconds: 92 },
                    { name: 'linux', state: 'passed', from: 94, seconds: 143, work: 'Build for Linux' },
                    { name: 'windows', state: 'passed', from: 94, seconds: 218, work: 'Build for Windows' },
                    { name: 'macos', state: 'running', from: 94, work: 'Sign and notarize' },
                    { name: 'publish', state: 'waiting', waitsFor: ['linux', 'windows', 'macos'] },
                ]),
            },
        ],
        entries: [
            [21, user('Release 2.0. Write the notes from the commits.')],
            [20, bash('git log v1.9.0..HEAD --oneline', 'Read the commits since 1.9', '34 commits')],
            [
                15,
                bash(
                    'git commit -am "Release 2.0.0" && git tag v2.0.0',
                    'Commit and tag the version',
                    '[main] Release 2.0.0'
                ),
            ],
            [14, bash('git push origin main v2.0.0', 'Push the release', 'To github.com:alexrivera/tidepool.git')],
            [
                13,
                says(
                    'Version 2.0.0 is tagged and the release is building.\n\n### In this version\n\n- **Watch several folders** at once\n- **Rebuilds are 3 times faster** on large projects\n- One config file instead of three\n\nI’ll tell you when it is published.'
                ),
            ],
        ],
    });
    computer.chat({
        id: 'cht_triage',
        projectId: TIDEPOOL,
        folderId: TIDE,
        title: 'Sort the new issues',
        engine: 'grok',
        model: 'grok-code',
        status: 'succeeded',
        unread: true,
        entries: [
            [83, user('Go through the issues of this week and tell me what matters.')],
            [82, bash('gh issue list --limit 50 --json number,title,labels', 'Read the open issues', '23 issues')],
            [78, says(triage)],
        ],
    });
}

/* Personal */

export function addPersonal(computer: DeviceBuilder): void {
    const home = '/Users/alex/Clowdy/Personal';

    computer.space({
        id: PERSONAL,
        name: 'Personal',
        taskPrefix: 'PER',
        position: 0,
        personal: true,
        folders: [{ id: 'fld_personal', path: home }],
    });
    computer.device.files[home] = { 'lisbon.md': '# Lisbon\n\nFerry at 11:00 on Sunday.\n' };
    computer.data.files[home] = ['lisbon.md'];
    computer.data.icons[home] = HOME_ICON;
    computer.chat({
        id: 'cht_lisbon',
        projectId: PERSONAL,
        title: 'Weekend in Lisbon',
        engine: 'claude',
        model: 'sonnet',
        effort: 'low',
        status: 'succeeded',
        entries: [
            [60 * 9, user('Plan a weekend in Lisbon for me. I like walking and good food.')],
            [60 * 9 - 1, says(lisbon)],
        ],
    });
    computer.chat({
        id: 'cht_wifi',
        projectId: PERSONAL,
        title: 'Why is the Wi-Fi slow at home',
        engine: 'antigravity',
        model: 'gemini-flash',
        status: 'succeeded',
        entries: [
            [60 * 28, user('The Wi-Fi in the bedroom is slow. What should I check?')],
            [
                60 * 28 - 1,
                bash(
                    'networksetup -getinfo Wi-Fi && ping -c 20 192.168.1.1',
                    'Measure the connection',
                    '20 packets transmitted, 17 received, 15% packet loss'
                ),
            ],
            [
                60 * 28 - 2,
                says(
                    'You lose **15% of packets** on the way to the router, so it is the signal and not your provider.\n\n1. Switch the bedroom to the 2.4 GHz network, it goes through walls better\n2. Move the router out of the cabinet\n3. If that is not enough, one more access point in the hall solves it'
                ),
            ],
        ],
    });
}
