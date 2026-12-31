/** The code of the scenario: a small analytics app, before and after what the agents did. */

import type { DemoFile } from '../runtime/checkout';

const added = (path: string, after: string): DemoFile => ({ path, before: null, after });
const changed = (path: string, before: string, after: string): DemoFile => ({ path, before, after });

const DASHBOARD_BEFORE = `import { useQuery } from '../data/useQuery';
import { Page } from '../ui/Page';
import { Spinner } from '../ui/Spinner';

export function Dashboard() {
    const { data, isLoading } = useQuery('/api/stats');

    if (isLoading) return <Spinner />;

    return (
        <Page title="Dashboard">
            <h2>Visitors: {data.visitors}</h2>
            <h2>Orders: {data.orders}</h2>
            <h2>Revenue: {data.revenue}</h2>
        </Page>
    );
}
`;

const DASHBOARD_AFTER = `import { useState } from 'react';

import { useQuery } from '../data/useQuery';
import { Page } from '../ui/Page';
import { ChartGrid } from './ChartGrid';
import { MetricTile } from './MetricTile';
import { PeriodSwitch, type Period } from './PeriodSwitch';

export function Dashboard() {
    const [period, setPeriod] = useState<Period>('week');
    const { data, isLoading } = useQuery('/api/metrics', { period });

    return (
        <Page title="Dashboard" actions={<PeriodSwitch value={period} onChange={setPeriod} />}>
            <div className="tiles">
                <MetricTile label="Visitors" metric={data?.visitors} isLoading={isLoading} />
                <MetricTile label="Orders" metric={data?.orders} isLoading={isLoading} />
                <MetricTile label="Revenue" metric={data?.revenue} isLoading={isLoading} format="money" />
            </div>
            <ChartGrid series={data?.series} period={period} />
        </Page>
    );
}
`;

const METRIC_TILE = `import { formatChange, formatValue, type Format } from '../data/format';
import { Skeleton } from '../ui/Skeleton';

import type { Metric } from '../data/types';

interface MetricTileProps {
    label: string;
    metric?: Metric;
    isLoading: boolean;
    format?: Format;
}

export function MetricTile({ label, metric, isLoading, format = 'number' }: MetricTileProps) {
    if (isLoading || !metric) return <Skeleton height={96} />;

    const isUp = metric.change >= 0;

    return (
        <section className="tile">
            <h3>{label}</h3>
            <strong>{formatValue(metric.value, format)}</strong>
            <span data-trend={isUp ? 'up' : 'down'}>{formatChange(metric.change)}</span>
        </section>
    );
}
`;

const CHART_GRID = `import { LineChart } from '../ui/LineChart';

import type { Series } from '../data/types';
import type { Period } from './PeriodSwitch';

interface ChartGridProps {
    series?: Series[];
    period: Period;
}

export function ChartGrid({ series = [], period }: ChartGridProps) {
    return (
        <div className="charts">
            {series.map(({ id, title, points }) => (
                <figure key={id}>
                    <figcaption>{title}</figcaption>
                    <LineChart points={points} ticks={period === 'week' ? 7 : 12} />
                </figure>
            ))}
        </div>
    );
}
`;

const PERIOD_SWITCH = `export type Period = 'week' | 'month' | 'year';

const PERIODS: Period[] = ['week', 'month', 'year'];

interface PeriodSwitchProps {
    value: Period;
    onChange: (period: Period) => void;
}

export function PeriodSwitch({ value, onChange }: PeriodSwitchProps) {
    return (
        <div role="radiogroup" aria-label="Period">
            {PERIODS.map(period => (
                <button key={period} role="radio" aria-checked={period === value} onClick={() => onChange(period)}>
                    {period}
                </button>
            ))}
        </div>
    );
}
`;

const METRICS_BEFORE = `import { db } from './db';

export async function getStats() {
    const [row] = await db.query('select count(*) as visitors from visits');

    return row;
}
`;

const METRICS_AFTER = `import { db } from './db';
import { previousPeriod, startOf, type Period } from './period';

/** The metrics of a period, each compared with the period before it. */
export async function getMetrics(period: Period) {
    const from = startOf(period);
    const [current, previous] = await Promise.all([
        db.metrics({ from }),
        db.metrics(previousPeriod(from, period)),
    ]);

    return {
        visitors: compare(current.visitors, previous.visitors),
        orders: compare(current.orders, previous.orders),
        revenue: compare(current.revenue, previous.revenue),
        series: await db.series({ from, step: period === 'year' ? 'month' : 'day' }),
    };
}

const compare = (value: number, before: number) => ({
    value,
    change: before === 0 ? 0 : (value - before) / before,
});
`;

const FORMAT_BEFORE = `export const money = (value: number) => '$' + value.toFixed(2);
`;

export const FORMAT_AFTER = `export type Format = 'number' | 'money';

const number = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const money = new Intl.NumberFormat('en', { style: 'currency', currency: 'USD', notation: 'compact' });

export const formatValue = (value: number, format: Format) => (format === 'money' ? money : number).format(value);

export const formatChange = (change: number) => (change >= 0 ? '+' : '') + (change * 100).toFixed(1) + '%';
`;

export const DASHBOARD_FILES: DemoFile[] = [
    changed('src/dashboard/Dashboard.tsx', DASHBOARD_BEFORE, DASHBOARD_AFTER),
    added('src/dashboard/MetricTile.tsx', METRIC_TILE),
    added('src/dashboard/ChartGrid.tsx', CHART_GRID),
    added('src/dashboard/PeriodSwitch.tsx', PERIOD_SWITCH),
    changed('src/data/format.ts', FORMAT_BEFORE, FORMAT_AFTER),
    changed('server/metrics.ts', METRICS_BEFORE, METRICS_AFTER),
];

/* Saved views */

const VIEW_TYPES = `export interface SavedView {
    id: string;
    name: string;
    filters: Filter[];
    sort: { column: string; direction: 'asc' | 'desc' };
    /** Everyone in the workspace sees a shared view. */
    isShared: boolean;
}

export interface Filter {
    column: string;
    operator: 'is' | 'is-not' | 'contains' | 'greater' | 'less';
    value: string;
}
`;

const VIEW_STORE_FIRST = `import type { SavedView } from './types';

export class ViewStore {
    #views = new Map<string, SavedView>();

    constructor(private readonly api: Api) {}

    async load() {
        for (const view of await this.api.get<SavedView[]>('/views')) this.#views.set(view.id, view);
    }

    get all() {
        return [...this.#views.values()];
    }

    async save(view: SavedView) {
        this.#views.set(view.id, view);
        await this.api.put('/views/' + view.id, view);
    }
}
`;

const VIEW_STORE_AFTER = `import type { SavedView } from './types';

export class ViewStore {
    #views = new Map<string, SavedView>();

    constructor(private readonly api: Api) {}

    async load() {
        for (const view of await this.api.get<SavedView[]>('/views')) this.#views.set(view.id, view);
    }

    /** The person's own views first, then the shared ones, each by name. */
    get all() {
        return [...this.#views.values()].sort(
            (a, b) => Number(a.isShared) - Number(b.isShared) || a.name.localeCompare(b.name)
        );
    }

    async save(view: SavedView) {
        const before = this.#views.get(view.id);

        this.#views.set(view.id, view);

        try {
            await this.api.put('/views/' + view.id, view);
        } catch (error) {
            // The list shows what the server has.
            if (before) this.#views.set(view.id, before);
            else this.#views.delete(view.id);

            throw error;
        }
    }
}
`;

const REPORTS_BEFORE = `import { ReportTable } from './ReportTable';

export function Reports({ rows }: { rows: Row[] }) {
    return (
        <main>
            <h1>Reports</h1>
            <ReportTable rows={rows} />
        </main>
    );
}
`;

const REPORTS_AFTER = `import { SavedViews } from '../views/SavedViews';
import { useView } from '../views/useView';
import { ReportTable } from './ReportTable';

export function Reports({ rows }: { rows: Row[] }) {
    const { view, select } = useView();

    return (
        <main>
            <header>
                <h1>{view?.name ?? 'Reports'}</h1>
                <SavedViews selected={view?.id} onSelect={select} />
            </header>
            <ReportTable rows={rows} filters={view?.filters} sort={view?.sort} />
        </main>
    );
}
`;

const SAVED_VIEWS = `import { Menu, MenuItem } from '../ui/Menu';
import { useViews } from './useViews';

export function SavedViews({ selected, onSelect }: SavedViewsProps) {
    const views = useViews();

    return (
        <Menu label="Saved views" selected={selected} onSelect={onSelect}>
            {views.map(view => (
                <MenuItem key={view.id} id={view.id} badge={view.isShared ? 'Shared' : undefined}>
                    {view.name}
                </MenuItem>
            ))}
        </Menu>
    );
}
`;

const VIEW_TEST = `import { expect, test, vi } from 'vitest';

import { ViewStore } from './ViewStore';

test('puts the old view back when the server refuses the new one', async () => {
    const api = { get: async () => [view({ name: 'Weekly' })], put: vi.fn().mockRejectedValue(new Error('409')) };
    const store = new ViewStore(api);

    await store.load();
    await expect(store.save(view({ name: 'Monthly' }))).rejects.toThrow();

    expect(store.all[0]?.name).toBe('Weekly');
});
`;

export const VIEWS_FIRST: DemoFile[] = [
    added('src/views/types.ts', VIEW_TYPES),
    added('src/views/ViewStore.ts', VIEW_STORE_FIRST),
];
export const VIEWS_SECOND: DemoFile[] = [
    added('src/views/SavedViews.tsx', SAVED_VIEWS),
    changed('src/reports/Reports.tsx', REPORTS_BEFORE, REPORTS_AFTER),
];
export const VIEWS_UNCOMMITTED: DemoFile[] = [
    changed('src/views/ViewStore.ts', VIEW_STORE_FIRST, VIEW_STORE_AFTER),
    added('src/views/ViewStore.test.ts', VIEW_TEST),
];

/* Single sign-on */

const SSO_ROUTE = `import { Router } from 'express';

import { createSession } from './session';
import { discover, exchange } from './oidc';

export const sso = Router();

sso.get('/sso/:workspace', async (request, response) => {
    const provider = await discover(request.params.workspace);
    if (!provider) return response.redirect('/login?error=no-sso');

    response.redirect(provider.authorizeUrl({ state: request.session.id }));
});

sso.get('/sso/callback', async (request, response) => {
    if (request.query.state !== request.session.id) return response.sendStatus(400);

    const profile = await exchange(String(request.query.code));

    await createSession(request, profile);
    response.redirect('/');
});
`;

const LOGIN_BEFORE = `export function Login() {
    return (
        <Card title="Sign in">
            <PasswordForm />
        </Card>
    );
}
`;

const LOGIN_AFTER = `export function Login() {
    const [workspace, setWorkspace] = useState('');

    return (
        <Card title="Sign in">
            <PasswordForm />
            <Divider>or</Divider>
            <TextField label="Workspace" value={workspace} onChange={setWorkspace} />
            <Button href={'/sso/' + workspace} disabled={!workspace}>
                Continue with SSO
            </Button>
        </Card>
    );
}
`;

const SSO_TEST = `import request from 'supertest';
import { expect, test } from 'vitest';

import { app } from '../app';

test('refuses a callback with the state of another session', async () => {
    const response = await request(app).get('/sso/callback?code=1&state=other');

    expect(response.status).toBe(400);
});
`;

export const SSO_SERVER: DemoFile[] = [added('server/auth/sso.ts', SSO_ROUTE)];
export const SSO_LOGIN: DemoFile[] = [changed('src/auth/Login.tsx', LOGIN_BEFORE, LOGIN_AFTER)];
export const SSO_TESTS: DemoFile[] = [added('server/auth/sso.test.ts', SSO_TEST)];

/* Time zones */

const PERIOD_BEFORE = `export function startOfDay(date: Date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}
`;
const PERIOD_AFTER = `/** The day starts where the workspace is, not where the server runs. */
export function startOfDay(date: Date, timeZone: string) {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone }).format(date);

    return zonedTime(day, timeZone);
}
`;

export const TIMEZONE_FILES: DemoFile[] = [changed('server/period.ts', PERIOD_BEFORE, PERIOD_AFTER)];

/* Slow queries */

const CACHE = `import { createHash } from 'node:crypto';

import { redis } from './redis';

const TTL_SECONDS = 60;

export async function cached<T>(sql: string, params: unknown[], run: () => Promise<T>): Promise<T> {
    const key = 'q:' + createHash('sha1').update(sql + JSON.stringify(params)).digest('hex');
    const known = await redis.get(key);

    if (known) return JSON.parse(known) as T;

    const result = await run();

    await redis.set(key, JSON.stringify(result), { EX: TTL_SECONDS });

    return result;
}
`;
const DB_BEFORE = `export const db = {
    query: (sql: string, params: unknown[] = []) => pool.query(sql, params),
};
`;
const DB_AFTER = `import { cached } from './cache';

export const db = {
    query: (sql: string, params: unknown[] = []) => cached(sql, params, () => pool.query(sql, params)),
};
`;

export const CACHE_FILES: DemoFile[] = [added('server/cache.ts', CACHE), changed('server/db.ts', DB_BEFORE, DB_AFTER)];

/* What the repository has besides */

const README = `# Orbit

Product analytics for small teams: see what people do in your app, without a data team.

## Start

\`\`\`sh
bun install
bun run dev
\`\`\`

| Folder | What is in it |
| --- | --- |
| \`src\` | The web app |
| \`server\` | The API and the jobs |
| \`docs\` | How it works |
`;

export const ORBIT_FILES: Record<string, string> = {
    'README.md': README,
    'package.json': `{
    "name": "orbit",
    "private": true,
    "type": "module",
    "scripts": {
        "dev": "vite",
        "api": "bun --watch server/index.ts",
        "test": "vitest run",
        "typecheck": "tsc --noEmit"
    }
}
`,
    'src/main.tsx': `import { createRoot } from 'react-dom/client';

import { App } from './App';

createRoot(document.getElementById('root')!).render(<App />);
`,
    'src/App.tsx': `import { Route, Routes } from './router';
import { Dashboard } from './dashboard/Dashboard';
import { Reports } from './reports/Reports';

export function App() {
    return (
        <Routes>
            <Route path="/" component={Dashboard} />
            <Route path="/reports" component={Reports} />
        </Routes>
    );
}
`,
    'src/dashboard/Dashboard.tsx': DASHBOARD_BEFORE,
    'src/data/format.ts': FORMAT_BEFORE,
    'src/data/types.ts': `export interface Metric {
    value: number;
    /** Against the period before, as a share: 0.12 is 12% more. */
    change: number;
}

export interface Series {
    id: string;
    title: string;
    points: Array<{ at: string; value: number }>;
}
`,
    'src/reports/Reports.tsx': REPORTS_BEFORE,
    'src/auth/Login.tsx': LOGIN_BEFORE,
    'server/index.ts': `import { app } from './app';

app.listen(4000, () => console.log('The API is on http://localhost:4000'));
`,
    'server/metrics.ts': METRICS_BEFORE,
    'server/db.ts': DB_BEFORE,
    'server/period.ts': PERIOD_AFTER,
    'styles/tokens.css': `:root {
    --surface: #ffffff;
    --text: #16181d;
    --muted: #6b7280;
    --accent: #5b5bd6;
    --radius: 12px;
}
`,
};

/* Dark charts, which an agent writes while the visitor looks on */

export const DARK_TOKENS = `
@media (prefers-color-scheme: dark) {
    :root {
        --surface: #17181c;
        --text: #eceef2;
        --muted: #9aa1ad;
        --accent: #8f8ff0;
    }
}
`;
export const CHART_COLORS = `/** The charts are drawn on a canvas, so they read the colors of the page themselves. */
export function chartColors(root: Element = document.documentElement) {
    const styles = getComputedStyle(root);
    const color = (name: string) => styles.getPropertyValue(name).trim();

    return { line: color('--accent'), grid: color('--muted'), label: color('--text') };
}
`;
export const CHART_COLORS_TEST = `import { expect, it } from 'vitest';

import { chartColors } from './colors';

it('follows the page', () => {
    document.documentElement.style.setProperty('--accent', '#8f8ff0');

    expect(chartColors().line).toBe('#8f8ff0');
});
`;

/* The shop */

const CART_BEFORE = `export function cartTotal(items: CartItem[], coupon?: Coupon) {
    const total = items.reduce((sum, item) => sum + item.price * item.count, 0);

    return coupon ? total * (1 - coupon.percent) : total;
}
`;
const CART_AFTER = `/** In cents, so the total never has a fraction of one. */
export function cartTotal(items: CartItem[], coupon?: Coupon) {
    const total = items.reduce((sum, item) => sum + item.priceCents * item.count, 0);

    return coupon ? Math.round(total * (100 - coupon.percent) / 100) : total;
}
`;

export const CART_FILES: DemoFile[] = [changed('src/cart/total.ts', CART_BEFORE, CART_AFTER)];

export const SHOP_FILES: Record<string, string> = {
    'README.md': `# Storefront

The Northwind shop: catalog, cart and checkout.
`,
    'src/cart/total.ts': CART_BEFORE,
    'src/checkout/Checkout.vue': `<script setup lang="ts">
import { useCart } from '../cart/useCart';

const { items, total } = useCart();
</script>

<template>
    <CheckoutSteps :items="items" :total="total" />
</template>
`,
};
