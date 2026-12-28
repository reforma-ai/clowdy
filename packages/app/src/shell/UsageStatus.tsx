import { Button } from '@clowdy/components/Button';
import { For } from '@clowdy/components/For';
import { OverlayTriggerStateContext, Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import { Show } from '@clowdy/components/Show';
import { Badge } from '@clowdy/components/Tag';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { use, useEffect, useRef, useState } from 'react';

import { useBoundPlaceTransport } from '../daemon/usePlaceTransport';
import { connectedTransport, deviceChoices } from '../features/backends/useDevice';
import { openDeviceSettings } from '../features/settings/openDeviceSettings';
import { ProviderIcon } from '../features/settings/providers/ProviderIcon';
import {
    accountLine,
    hasUsageToShow,
    headlineWindow,
    isUsableProvider,
    providerAgents,
    scopedHotWindow,
    USAGE_DANGER_PERCENT,
    usageTone,
    weeklyMark,
    windowPercent,
} from '../features/settings/providers/providerView';
import { RefreshUsageButton, UsageReading } from '../features/settings/providers/UsageRows';
import { waitForRead } from '../features/settings/providers/useAgentCommands';
import { describeRemaining, formatRemaining } from '../shared';
import { displayError } from '../shared/i18nDaemon';
import { useNow } from '../shared/useNow';
import { useRootStore } from '../stores';
import { daemonAgentsState, daemonCommand, daemonRefreshAgents } from '../stores/daemonScope';
import styles from './UsageStatus.module.css';

import type { AgentInfo } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';
import type { RootStore } from '../stores';

/**
 * How often the header reads the agents again while the window is open. The daemon reads a provider's usage again only when its
 * last read is older than its own freshness (90 s), so asking is cheap; a hidden window does not need the numbers.
 */
const POLL_MS = 5 * 60_000;

/**
 * The badge is plain until the danger tone of its nearest window, from 90%, and then red. The warning tone (orange, from 80%) is for
 * the bars in the popover, not for the button, which would be orange for a long time before there is anything to do, and not for the
 * week line, which stays the primary color until 90%.
 * A fuller week does not turn the chip red either: the number on it is the nearest window, and a red chip would read as that window.
 */
const badgeColor = (percent: number | undefined) =>
    percent !== undefined && usageTone(percent) === 'danger' ? 'danger' : 'secondary';

/**
 * A window that comes back gets a `focus` and a `visibilitychange` together, and a tick can land right after them: one read answers
 * every trigger that arrives within this time of the one before it.
 */
const COALESCE_MS = 1_000;

/** Resolves the daemon transport whose provider usage should appear in the header (bound context, active Space/chat device, or first connected cloud device). */
function useUsageTransport(root: RootStore): Transport {
    const bound = useBoundPlaceTransport();
    if (bound) return bound;

    const projectId = root.selectedProjectId;
    if (projectId) {
        const ui = root.selectedProjectUi;
        if (ui?.draft && ui.draftDaemonId) {
            return root.daemons.transportOf(ui.draftDaemonId);
        }
        {
            const activeBinding = root.activePlaceBinding(projectId);
            if (activeBinding?.transport) return activeBinding.transport;
        }
        if (!ui?.draft && (ui?.chatId || ui?.runId)) {
            const resolved = root.transportFor({
                projectId,
                chatId: ui.chatId,
                runId: ui.runId,
                workspaceId: ui.sidePanelPlace?.workspace?.id ?? ui.draftWorkspaceRow?.id,
            });
            if (resolved !== root.transport) return resolved;
        }
    }

    if (root.cloudOnly) {
        const { devices, chosenId } = deviceChoices(root, root.ui.settingsDaemonId);
        const daemonId = chosenId ?? devices.find(device => connectedTransport(root, device.daemonId))?.daemonId;
        return connectedTransport(root, daemonId) ?? root.transport;
    }

    return root.transport;
}

/** Reads the agents again every five minutes and when the window comes back, so the badges are not hours old. Cleans up with the component. */
function useUsagePolling(root: RootStore, transport: Transport) {
    const pollable = !root.cloudOnly || transport !== root.transport;

    useEffect(() => {
        if (!pollable) return;
        let lastAt = Number.NEGATIVE_INFINITY;
        const refetch = (clearFailedBackoff = false) => {
            const at = Date.now();

            if (document.hidden || at - lastAt < COALESCE_MS) return;

            lastAt = at;

            if (
                clearFailedBackoff &&
                daemonAgentsState(root, transport).agents.some(
                    agent =>
                        agent.enabled &&
                        agent.status === 'ready' &&
                        (agent.usage?.state === 'error' || agent.signIn?.status === 'unknown')
                )
            ) {
                void daemonCommand(root, transport, { type: 'agents.refresh', failedOnly: true }).then(result => {
                    if (!result.ok) void daemonRefreshAgents(root, transport);
                });
                return;
            }

            void daemonRefreshAgents(root, transport);
        };
        const onOnline = () => refetch(true);
        const onWake = () => refetch(false);
        const timer = setInterval(onWake, POLL_MS);

        // The window gains focus (a click on it, switching back to the app), becomes visible again (restored, another desktop), or regains network connectivity.
        window.addEventListener('focus', onWake);
        window.addEventListener('online', onOnline);
        document.addEventListener('visibilitychange', onWake);

        return () => {
            clearInterval(timer);
            window.removeEventListener('focus', onWake);
            window.removeEventListener('online', onOnline);
            document.removeEventListener('visibilitychange', onWake);
        };
    }, [root, transport, pollable]);
}

/**
 * The refresh button of the popover: asks the daemon to read again and is pending until some provider was read again, because the
 * daemon answers before it has read. The state lives in the badges, so closing the popover does not end the wait.
 */
function useUsageRefresh(root: RootStore, transport: Transport) {
    const [isRefreshing, setIsRefreshing] = useState(false);
    const isMounted = useRef(true);

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
        };
    }, []);

    const refresh = async () => {
        // Every provider counts, usable or not: a provider switched off while the wait runs must not make the last read look older, and so look like a new one.
        const lastRead = () =>
            Math.max(
                0,
                ...providerAgents(daemonAgentsState(root, transport).agents).map(agent => agent.signIn?.checkedAt ?? 0)
            );
        const before = lastRead();

        setIsRefreshing(true);

        const result = await daemonCommand(root, transport, { type: 'agents.refresh' });

        if (result.ok) {
            await daemonRefreshAgents(root, transport);
            await waitForRead(root, lastRead, before, () => isMounted.current, transport);
        } else {
            toast.error({ message: displayError(result.error) });
        }

        if (isMounted.current) setIsRefreshing(false);
    };

    return { isRefreshing, refresh };
}

/** The week line and the model-limit dot, in the order they are drawn, for the badge's label. */
function markLabel(agent: AgentInfo): string {
    const week = weeklyMark(agent);
    const hot = scopedHotWindow(agent);
    const parts = [week, hot].flatMap(window => (window ? [`${window.label} ${windowPercent(window)}%`] : []));

    return parts.join(', ');
}

/** What a screen reader hears for a badge: the provider, how much is used and when it resets, or why there is no number. The week and a hot model limit are named when their marks are drawn. */
function badgeLabel(agent: AgentInfo, now: number): string {
    const headline = headlineWindow(agent);
    const marks = markLabel(agent);

    if (headline) {
        const reset =
            headline.resetsAt === undefined ? '' : `, resets in ${describeRemaining(headline.resetsAt - now)}`;

        return `${agent.name} usage ${windowPercent(headline)}%${reset}${marks ? `, ${marks}` : ''}`;
    }

    if (marks) return `${agent.name} usage: ${marks}`;

    if (agent.signIn?.status === 'signed-out') return `${agent.name} usage: not signed in`;

    return `${agent.name} usage: not available`;
}

/**
 * One provider: its mark, the percent used of its nearest limit (`headlineWindow`) and the time to its reset. Under that text, a line for the
 * longer plan window once it is ahead and at least 60% used (`weeklyMark`), terracotta until 90% and red from then; a red dot after the reset when a single model's limit is at
 * the danger tone and the plan is not (`scopedHotWindow`). The mark alone, muted, when there is no reading. It has no tooltip: what one
 * would say is already on the badge, and its label is for a screen reader.
 * A press opens the popover of the `PopoverTrigger` it sits in, which also sets its `aria-expanded` and gives it back the focus.
 */
function UsageBadge({ agent, now, inChat }: { agent: AgentInfo; now: number; inChat?: boolean }) {
    const headline = headlineWindow(agent);
    const week = weeklyMark(agent);
    const hot = scopedHotWindow(agent);
    const percent = headline ? windowPercent(headline) : undefined;
    const color = badgeColor(percent);
    const label = badgeLabel(agent, now);

    return (
        <Button
            variant="filling"
            size="sm"
            color={color}
            className={styles.badge}
            data-in-chat={inChat || undefined}
            data-muted={(percent === undefined && !hot) || undefined}
            aria-label={label}
        >
            <ProviderIcon agentId={agent.id} size={16} />
            <Show when={headline}>
                {reading => (
                    <span className={styles.figures}>
                        <span>{`${windowPercent(reading)}%`}</span>
                        {reading.resetsAt !== undefined && (
                            <Text className={styles.reset} color={color === 'danger' ? 'inherit' : 'secondary'}>
                                {formatRemaining(reading.resetsAt - now)}
                            </Text>
                        )}
                        <Show when={week}>
                            {longer => {
                                const used = windowPercent(longer);

                                return (
                                    <span
                                        className={styles.week}
                                        data-week=""
                                        data-tone={used >= USAGE_DANGER_PERCENT ? 'danger' : undefined}
                                        style={{ width: `${used}%` }}
                                    />
                                );
                            }}
                        </Show>
                    </span>
                )}
            </Show>
            <Show when={hot}>
                <span className={styles.hot} data-hot="" />
            </Show>
        </Button>
    );
}

interface ProviderUsageProps {
    agent: AgentInfo;
    now: number;
    onOpenProviders: () => void;
    isRefreshing: boolean;
    /** Absent for a provider under another one, whose button reads this one too. */
    onRefresh?: () => void;
}

/** One provider in the popover: who is signed in, with the button that reads again at the end of that line, and its windows, or why there is nothing to show. */
function ProviderUsage({ agent, now, onOpenProviders, isRefreshing, onRefresh }: ProviderUsageProps) {
    const line = accountLine(agent);
    const isSignedIn = agent.signIn?.status === 'signed-in';
    const isSignedOut = agent.signIn?.status === 'signed-out';
    const { usage } = agent;
    const who = (isSignedIn && (agent.signIn?.account?.email || agent.signIn?.account?.name)) || agent.name;

    return (
        <section className={styles.provider} aria-label={agent.name}>
            <header className={styles.who}>
                <ProviderIcon agentId={agent.id} size={16} />
                <Text variant="sm" weight="medium" truncate className={styles.account} title={who}>
                    {who}
                </Text>
                <Show when={isSignedIn ? line.plan : undefined}>
                    {plan => (
                        <Badge size="xs" color="secondary" textValue={plan} className={styles.plan}>
                            {plan}
                        </Badge>
                    )}
                </Show>
                {onRefresh && (
                    <RefreshUsageButton
                        size="sm"
                        isRefreshing={isRefreshing}
                        onRefresh={onRefresh}
                        className={styles.refresh}
                    />
                )}
            </header>

            {isSignedOut && (
                <div className={styles.note}>
                    <Text variant="sm" color="secondary">
                        {m.desktop_settings_provider_usage_sign_in()}
                    </Text>
                    <Button variant="bordered" size="xs" onPress={onOpenProviders}>
                        {m.desktop_settings_usage_open_providers()}
                    </Button>
                </div>
            )}

            {!isSignedOut && usage && <UsageReading usage={usage} now={now} />}
        </section>
    );
}

interface UsagePopoverProps {
    /** The provider of the badge that opened it, and in a chat the others after it. */
    agents: readonly AgentInfo[];
    now: number;
    isRefreshing: boolean;
    onRefresh: () => void;
    transport: Transport;
}

/**
 * The popover of a badge: the provider it belongs to, with a bar per window, under the badge. It has no title: the account line says whose it is. Every badge has one of its own (React Aria gives each
 * trigger its own state, so only the badge that opened it is expanded), but only the open one is drawn. The refresh button reads every provider again.
 */
function UsagePopover({ agents, now, isRefreshing, onRefresh, transport }: UsagePopoverProps) {
    const root = useRootStore();
    const overlay = use(OverlayTriggerStateContext);

    return (
        <Popover
            placement="bottom"
            spacing="none"
            aria-label={
                agents.length === 1
                    ? `${agents[0]!.name} plan usage`
                    : m.desktop_settings_copy_plan_usage_of_the_providers()
            }
            className={styles.popover}
        >
            <PopoverScroll maxHeight="min(70vh, 34rem)">
                <div className={styles.panel}>
                    {agents.map((agent, index) => (
                        <ProviderUsage
                            key={agent.id}
                            agent={agent}
                            now={now}
                            isRefreshing={isRefreshing}
                            onRefresh={index === 0 ? onRefresh : undefined}
                            onOpenProviders={() => {
                                overlay?.close();
                                openDeviceSettings(root, 'providers', transport);
                            }}
                        />
                    ))}
                </div>
            </PopoverScroll>
        </Popover>
    );
}

/** The badges and their popovers, drawn only while some provider is usable, so the clock below ticks only then. */
function UsageBadges({ providers, transport }: { providers: readonly AgentInfo[]; transport: Transport }) {
    const root = useRootStore();
    const now = useNow();
    const { isRefreshing, refresh } = useUsageRefresh(root, transport);

    return (
        <div
            className={styles.group}
            data-compact={providers.length >= 4 || undefined}
            role="group"
            aria-label={m.desktop_settings_copy_plan_usage_of_the_providers()}
        >
            <For each={providers}>
                {agent => (
                    <PopoverTrigger key={agent.id}>
                        <UsageBadge agent={agent} now={now} />
                        <UsagePopover
                            agents={[agent]}
                            now={now}
                            isRefreshing={isRefreshing}
                            onRefresh={() => void refresh()}
                            transport={transport}
                        />
                    </PopoverTrigger>
                )}
            </For>
        </div>
    );
}

/**
 * The window header's usage status: a badge for each provider that is switched on and installed and has something to show (`hasUsageToShow`), with the percent used of its
 * nearest limit and the time to its reset, a line under that text for the week once it is ahead, and a dot when a model's limit
 * is hot and the plan is not. A press opens a popover with every window of that provider alone. Nothing at all when
 * no provider is usable. It keeps the numbers fresh by reading the agents again every five minutes and when the window gets focus.
 */
export const UsageStatus = observer(function UsageStatus() {
    const root = useRootStore();
    const transport = useUsageTransport(root);
    const { agents } = daemonAgentsState(root, transport);
    const providers = providerAgents(agents).filter(agent => isUsableProvider(agent) && hasUsageToShow(agent));

    useUsagePolling(root, transport);

    return providers.length > 0 ? <UsageBadges providers={providers} transport={transport} /> : null;
});

/**
 * The limits in the header of a chat on a phone, which has no title band: one badge, of the provider the chat runs on. Its popover has that provider first and the others under
 * it, since the phone shows them nowhere else. A provider that has no limits to show is its mark alone. Nothing when no provider has any.
 */
export const ChatUsageStatus = observer(function ChatUsageStatus({ engine }: { engine: string | undefined }) {
    const root = useRootStore();
    const transport = useUsageTransport(root);
    const { agents } = daemonAgentsState(root, transport);
    const providers = providerAgents(agents).filter(agent => isUsableProvider(agent) && hasUsageToShow(agent));
    const current = agents.find(agent => agent.id === engine) ?? providers[0];

    useUsagePolling(root, transport);

    return current && providers.length > 0 ? (
        <ChatUsageBadge
            agent={current}
            providers={[
                ...providers.filter(agent => agent.id === current.id),
                ...providers.filter(agent => agent.id !== current.id),
            ]}
            transport={transport}
        />
    ) : null;
});

function ChatUsageBadge({
    agent,
    providers,
    transport,
}: {
    agent: AgentInfo;
    providers: readonly AgentInfo[];
    transport: Transport;
}) {
    const root = useRootStore();
    const now = useNow();
    const { isRefreshing, refresh } = useUsageRefresh(root, transport);

    return (
        <PopoverTrigger>
            <UsageBadge agent={agent} now={now} inChat />
            <UsagePopover
                agents={providers}
                now={now}
                isRefreshing={isRefreshing}
                onRefresh={() => void refresh()}
                transport={transport}
            />
        </PopoverTrigger>
    );
}
