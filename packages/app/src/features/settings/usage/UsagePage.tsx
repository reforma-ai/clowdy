import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { PanelLoadingState } from '@clowdy/components/Panel';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { formatList, getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronLeft, ChevronRight, Close, Folder } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { Fragment, useRef, useState } from 'react';
import { ToggleButton as Tile, ToggleButtonGroup as Tiles } from 'react-aria-components';
import { createPortal } from 'react-dom';

import { displayError } from '../../../shared/i18nDaemon';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { type RootStore, useRootStore } from '../../../stores';
import { ProviderIcon } from '../providers/ProviderIcon';
import { ReadFailed } from '../ReadFailed';
import { UsageChart } from './UsageChart';
import styles from './UsagePage.module.css';
import {
    barLabel,
    type CombinedUsage,
    combineUsage,
    countsIn,
    formatMetric,
    fullDate,
    historyOf,
    isKnown,
    isSameChoice,
    metricLabel,
    metricValue,
    pickedBar,
    rangeOf,
    rankModels,
    rankSpaces,
    shortLabel,
    stepUsage,
    totalsBy,
    USAGE_METRICS,
    type UsageBar,
    type UsageChoice,
    type UsageHistory,
    type UsageMetric,
    type UsageRange,
    type UsageRank,
    type UsageSpaceEntry,
    usageBars,
    usagePresets,
} from './usageView';
import { type DeviceUsage, type KeptUsage, type UsageKeeping, useUsage } from './useUsage';

import type { ReactNode } from 'react';
import type { DeviceChoice } from '../../backends/useDevice';

const PER_UNIT = {
    day: m.desktop_usage_per_day,
    week: m.desktop_usage_per_week,
    month: m.desktop_usage_per_month,
};

/** The Spaces of a device's journal under the Spaces of the window: one that several devices work in is one row. */
function spacesOf(root: RootStore, { device, usage }: DeviceUsage, range: UsageRange): UsageSpaceEntry[] {
    if (!usage) return [];
    const session = root.enrolled.get(device.daemonId);
    const linked = session && new Set(root.spaceLinksOf(session).map(({ projectId }) => projectId));
    return totalsBy(countsIn(usage.counts, range), count => count.projectId).map(([id, total]) => {
        const known = usage.spaceNames[id];
        // A copied data folder gives two devices the same ID for a Space of their own, so only a link makes two Spaces one.
        const isOwn = linked !== undefined && !linked.has(id);
        const projectId = session && !isOwn ? root.uiProjectIdFor(id, [session]) : id;
        const name = known && !isOwn ? (root.projectById(projectId)?.name ?? known) : known;
        return {
            ...total,
            projectId,
            name,
            id: isOwn ? `${device.daemonId}:${projectId}` : projectId,
            device: device.name,
        };
    });
}

/** The Spaces of a device that a backend answered for. It knows only its own Spaces by name. */
function keptSpacesOf(
    root: RootStore,
    { backendId, sourceId, name, counts, spaceNames }: KeptUsage,
    range: UsageRange
): UsageSpaceEntry[] {
    const device = name ?? m.desktop_usage_removed_device();
    return totalsBy(countsIn(counts, range), ({ spaceId }) => spaceId ?? '').map(([spaceId, total]) => {
        if (!spaceId)
            return { ...total, id: `local:${sourceId}`, projectId: '', name: m.desktop_usage_local_spaces(), device };
        const projectId = root.uiProjectIdOfSpace({ backendId, spaceId }) ?? spaceId;
        return {
            ...total,
            id: projectId,
            projectId,
            name: root.projectById(projectId)?.name ?? spaceNames[spaceId],
            device,
        };
    });
}

/** What the chosen count is, in a line under the title of the chart. */
function noteOf(root: RootStore, metric: UsageMetric, { total, models }: CombinedUsage): string {
    if (metric !== 'cost' && metricValue(metric, total) === 0) return m.desktop_usage_empty();
    switch (metric) {
        case 'tokens': {
            if (total.cacheInputTokens === 0) return m.desktop_usage_tokens_plain();
            const share = total.cacheReadTokens / total.cacheInputTokens;
            const percent = new Intl.NumberFormat(getLocale(), { style: 'percent' }).format(share);
            return m.desktop_usage_tokens_note({ percent });
        }
        case 'cost': {
            const engines = new Set(models.flatMap(({ engine, costUsd }) => (engine && costUsd ? [engine] : [])));
            if (engines.size === 0) return m.desktop_usage_cost_none();
            const { agents } = root.agentsFor({ transport: root.transport });
            const names = [...engines].map(engine => agents.find(({ id }) => id === engine)?.name ?? engine);
            return m.desktop_usage_cost_note({ agents: formatList(names) });
        }
        case 'chats':
            return m.desktop_usage_chats_note({ count: formatMetric('chats', total.threads) });
        case 'messages':
            return m.desktop_usage_messages_note();
        case 'runs':
            return m.desktop_usage_runs_note();
        case 'worktrees':
            return m.desktop_usage_worktrees_note();
        case 'pullRequests':
            return m.desktop_usage_pull_requests_note({
                count: formatMetric('pullRequests', total.agentPullRequests),
            });
    }
}

function Ranking({
    title,
    metric,
    rows,
    iconOf,
}: {
    title: string;
    metric: UsageMetric;
    rows: readonly UsageRank[];
    iconOf: (row: UsageRank) => ReactNode;
}) {
    if (rows.length === 0) return null;
    const most = Math.max(...rows.map(({ value }) => value));

    return (
        <SettingsLayout.Section title={title}>
            <SettingsLayout.Card divided={false}>
                <SettingsLayout.Block>
                    <ul className={styles.ranking}>
                        {rows.map(row => (
                            <li key={row.id} className={styles.rank}>
                                <span className={styles.rankIcon} aria-hidden>
                                    {iconOf(row)}
                                </span>
                                <Text variant="sm" truncate title={row.name}>
                                    {row.name}
                                </Text>
                                <span className={styles.rankTrack} aria-hidden>
                                    <span
                                        className={styles.rankBar}
                                        style={{ width: `${(row.value / most) * 100}%` }}
                                    />
                                </span>
                                <Text variant="sm" className={styles.rankValue}>
                                    {formatMetric(metric, row.value)}
                                </Text>
                            </li>
                        ))}
                    </ul>
                </SettingsLayout.Block>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}

/** The choice of an account to keep the totals of its devices on its backend. */
function KeepingRow({
    keeping: { connectionId, name, sync },
    onChange,
}: {
    keeping: UsageKeeping;
    onChange: (connectionId: string, sync: boolean) => Promise<void>;
}) {
    const [isSaving, setSaving] = useState(false);
    const start = async () => {
        setSaving(true);
        try {
            await onChange(connectionId, true);
            toast.success({ message: m.desktop_usage_sync_started() });
        } catch (error) {
            toast.error({ title: m.desktop_usage_sync_failed(), message: displayError(error) });
        }
        setSaving(false);
    };

    return (
        <SettingsLayout.Row
            searchId="usage.sync"
            title={m.desktop_usage_sync({ name })}
            description={m.desktop_usage_sync_description()}
        >
            <Switch
                size="sm"
                aria-label={m.desktop_usage_sync({ name })}
                isSelected={sync}
                isDisabled={isSaving}
                onChange={isOn => {
                    if (isOn) void start();
                    else
                        openConfirmModal({
                            title: m.desktop_usage_sync_stop_title({ name }),
                            message: m.desktop_usage_sync_stop_message(),
                            confirmLabel: m.desktop_usage_sync_stop(),
                            destructive: true,
                            errorIn: 'dialog',
                            onConfirm: () => onChange(connectionId, false),
                        });
                }}
            />
        </SettingsLayout.Row>
    );
}

/** The period the page counts: a menu of the usual ones between two arrows to what was before and after. */
function PeriodPicker({
    choice,
    label,
    history,
    stepTo,
    onChange,
}: {
    choice: UsageChoice;
    label: string;
    history: UsageHistory;
    stepTo: (direction: -1 | 1) => UsageChoice | undefined;
    onChange: (choice: UsageChoice) => void;
}) {
    const groups = usagePresets();
    const presets = groups.flat();
    const selected = presets.find(preset => isSameChoice(preset.choice, choice));
    const name = selected?.label ?? label;
    const arrow = (direction: -1 | 1) => {
        const next = stepTo(direction);
        return (
            <Button
                variant="filling"
                size="sm"
                iconOnly
                aria-label={direction < 0 ? m.desktop_usage_earlier() : m.desktop_usage_later()}
                isDisabled={!next}
                onPress={() => next && onChange(next)}
            >
                {direction < 0 ? <ChevronLeft /> : <ChevronRight />}
            </Button>
        );
    };

    return (
        <div className={styles.period} role="group" aria-label={m.desktop_usage_period()}>
            {arrow(-1)}
            <MenuTrigger>
                <Button size="sm" className={styles.periodTrigger} aria-label={`${m.desktop_usage_period()}: ${name}`}>
                    {name}
                    <ChevronDown />
                </Button>
                <Popover placement="bottom">
                    <Menu
                        aria-label={m.desktop_usage_period()}
                        selectionMode="single"
                        disallowEmptySelection
                        selectedKeys={selected ? [selected.id] : []}
                        disabledKeys={presets
                            .filter(({ choice: { picked, ...period } }) =>
                                picked
                                    ? history.first && picked < history.first
                                    : period.back > 0 && !isKnown(period, history)
                            )
                            .map(({ id }) => id)}
                        onAction={key => onChange(presets.find(({ id }) => id === key)!.choice)}
                    >
                        {groups.map((group, index) => (
                            <Fragment key={group[0]!.id}>
                                {index > 0 && <MenuSeparator />}
                                <MenuSection aria-label={group.map(preset => preset.label).join(', ')}>
                                    {group.map(preset => (
                                        <MenuItem key={preset.id} id={preset.id} text={preset.label} />
                                    ))}
                                </MenuSection>
                            </Fragment>
                        ))}
                    </Menu>
                </Popover>
            </MenuTrigger>
            {arrow(1)}
            <span className={styles.hidden} role="status">
                {`${m.desktop_usage_period()}: ${name}`}
            </span>
        </div>
    );
}

/** Settings > Usage: what the user's devices counted. The tiles choose what the chart and the rankings show, and a bar of the chart can be picked to count it alone. */
export const UsagePage = observer(function UsagePage({ headerTarget }: { headerTarget: HTMLElement | null }) {
    const root = useRootStore();
    const [choice, setChoice] = useState<UsageChoice>({ period: 30, back: 0 });
    const [metric, setMetric] = useState<UsageMetric>('tokens');
    const plotRef = useRef<HTMLDivElement>(null);
    const reading = useUsage();

    const read = reading.devices.filter(({ usage }) => usage);
    const failed = reading.devices.filter(({ usage }) => !usage);
    const outdated = failed.filter(({ isOutdated }) => isOutdated).map(({ device }) => device);
    const unread = [
        ...failed.filter(({ isOutdated }) => !isOutdated).map(({ device }) => device),
        ...reading.unreachable,
    ];
    const namesOf = (devices: readonly DeviceChoice[]) => ({ devices: formatList(devices.map(({ name }) => name)) });
    const notes = [
        reading.waiting.length > 0 && m.desktop_usage_connecting(namesOf(reading.waiting)),
        unread.length > 0 && m.desktop_usage_unread(namesOf(unread)),
        outdated.length > 0 && m.desktop_usage_outdated(namesOf(outdated)),
        reading.kept.length > 0 &&
            m.desktop_usage_kept({
                devices: formatList(reading.kept.map(({ name }) => name ?? m.desktop_usage_removed_device())),
            }),
    ].filter(note => note !== false);

    const sources = [...read.map(device => device.usage!), ...reading.kept];
    const history = historyOf(sources);
    const chartOf = (of: UsageChoice) => {
        const range = rangeOf(of);
        return usageBars(combineUsage(sources, range), range);
    };
    const { unit, bars } = chartOf(choice);
    const picked = pickedBar(bars, choice);
    /** What the page counts: the picked bar, or all of them. A picked day from before anything is known has no bar, and nothing. */
    const range = picked ?? (choice.picked ? { from: choice.picked, to: choice.picked } : rangeOf(choice));
    const label = shortLabel(
        { from: range.from ?? bars[0]!.from, to: range.to },
        picked ? unit === 'month' : choice.period === 'month' || choice.period === 'year'
    );

    const pick = (bar: UsageBar | undefined) =>
        setChoice({ period: choice.period, back: choice.back, picked: bar?.from });

    const content = () => {
        const isEmpty = read.length === 0 && reading.kept.length === 0;
        if (isEmpty && reading.isLoading) return <PanelLoadingState label={m.desktop_usage_loading()} />;

        const usage = combineUsage(sources, range);
        const title = PER_UNIT[unit]({ metric: metricLabel(metric) });
        const hasModels = metric === 'tokens' || metric === 'cost';

        return (
            <div className={styles.reading}>
                {isEmpty && (
                    <ReadFailed message={notes.join('. ') || m.desktop_usage_failed()} onRetry={reading.retry} />
                )}
                <section className={styles.overview} data-settings-search-id="usage.activity">
                    <Tiles
                        className={styles.tiles}
                        aria-label={m.desktop_usage_metric()}
                        selectionMode="single"
                        disallowEmptySelection
                        selectedKeys={[metric]}
                        onSelectionChange={([key]) => setMetric(key as UsageMetric)}
                    >
                        {USAGE_METRICS.map(id => (
                            <Tile key={id} id={id} className={styles.tile}>
                                <Text variant="sm" color="secondary" truncate>
                                    {metricLabel(id)}
                                </Text>
                                <Text variant="heading-2">{formatMetric(id, metricValue(id, usage.total))}</Text>
                            </Tile>
                        ))}
                    </Tiles>
                    <SettingsLayout.Card>
                        <SettingsLayout.Block className={styles.chartCard}>
                            <div className={styles.chartHead}>
                                <div className={styles.chartTitle}>
                                    <Text as="h2" variant="heading-5">
                                        {title}
                                    </Text>
                                    <Text variant="sm" color="secondary">
                                        {isEmpty ? m.desktop_usage_failed() : noteOf(root, metric, usage)}
                                    </Text>
                                </div>
                                {picked && (
                                    <Button
                                        size="xs"
                                        aria-label={`${barLabel(picked, unit)}: ${m.desktop_usage_show_period()}`}
                                        tooltip={m.desktop_usage_show_period()}
                                        onPress={() => {
                                            pick(undefined);
                                            // The button goes away with the choice.
                                            plotRef.current?.focus();
                                        }}
                                    >
                                        {barLabel(picked, unit)}
                                        <Close />
                                    </Button>
                                )}
                            </div>
                            <UsageChart
                                plotRef={plotRef}
                                metric={metric}
                                unit={unit}
                                bars={bars}
                                label={title}
                                picked={picked}
                                onPick={pick}
                            />
                        </SettingsLayout.Block>
                    </SettingsLayout.Card>
                </section>
                {hasModels && (
                    <Ranking
                        title={m.desktop_usage_models()}
                        metric={metric}
                        rows={rankModels(usage.models, metric)}
                        iconOf={({ engine }) => engine && <ProviderIcon agentId={engine} size={14} />}
                    />
                )}
                <Ranking
                    title="Spaces"
                    metric={metric}
                    rows={rankSpaces(
                        [
                            ...read.flatMap(device => spacesOf(root, device, range)),
                            ...reading.kept.flatMap(source => keptSpacesOf(root, source, range)),
                        ],
                        metric
                    )}
                    iconOf={({ projectId }) => {
                        const project = projectId && root.projectById(projectId);
                        return project ? <ProjectIcon project={project} /> : <Folder />;
                    }}
                />
                {reading.keeping.length > 0 && (
                    <SettingsLayout.Card divided>
                        {reading.keeping.map(keeping => (
                            <KeepingRow key={keeping.connectionId} keeping={keeping} onChange={reading.setSync} />
                        ))}
                    </SettingsLayout.Card>
                )}
                {usage.startedAt !== undefined && (
                    <div className={styles.notes}>
                        {[
                            m.desktop_usage_since({ date: fullDate(usage.startedAt) }),
                            m.desktop_usage_privacy_note(),
                            ...notes,
                        ].map(note => (
                            <Text key={note} variant="sm" color="secondary">
                                {note}
                            </Text>
                        ))}
                    </div>
                )}
            </div>
        );
    };

    return (
        <SettingsLayout.Page description={m.desktop_usage_description()}>
            {headerTarget &&
                createPortal(
                    <PeriodPicker
                        choice={choice}
                        label={label}
                        history={history}
                        stepTo={direction => stepUsage(choice, direction, history, of => chartOf(of).bars)}
                        onChange={setChoice}
                    />,
                    headerTarget
                )}
            {content()}
        </SettingsLayout.Page>
    );
});
