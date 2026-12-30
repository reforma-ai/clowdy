import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, AttentionCircle } from '@clowdy/icons/14';
import { COMMIT_MESSAGE_SETTING_ID } from '@clowdy/protocol';
import { useState } from 'react';

import { LinkButton } from '../../../shared/LinkButton';
import { useTerminalsStore } from '../../terminal/useTerminalsStore';
import {
    AccountLine,
    AccountNotice,
    SignInAction,
    SignInPanel,
    SignInStatus,
    SignInTerminalPanel,
    signInControlKind,
} from './Account';
import { CustomAgent } from './CustomAgent';
import { CustomAgentCheck } from './CustomAgentCheck';
import { MissingProviderDialog } from './MissingProviderDialog';
import { OperationDialog } from './OperationDialog';
import styles from './ProviderCard.module.css';
import { ProviderIcon } from './ProviderIcon';
import { ProviderAdvanced, ProviderSettings } from './ProviderSettings';
import { UsageBlock } from './UsageBlock';
import { useAgentCommands } from './useAgentCommands';
import { useOperation } from './useOperation';

import type { AgentInfo } from '@clowdy/protocol';

/** What pressing Update does: the CLI's own command on a copy the person installed, a fresh copy of the release on one of Clowdy's own. */
function updateHint(agent: AgentInfo, version: string): string {
    return agent.updateCommand
        ? m.desktop_settings_provider_update_command({ command: agent.updateCommand, version })
        : m.desktop_settings_provider_version({ version });
}

/**
 * One provider. Its first block is one row: the mark; the name over who is signed in; and at the end the button that reads the usage
 * again (not while a sign-in runs), the sign-in button and the switch. A running sign-in is a plate under that row.
 * Then what is left of its plan, its settings, and Advanced (which holds its program and environment), each in a block of its own. A provider that is off or not installed shows
 * less, because there is nothing to sign in to or to read.
 */
export function ProviderCard({ agent, unconfigured = false }: { agent: AgentInfo; unconfigured?: boolean }) {
    const terminals = useTerminalsStore();
    const commands = useAgentCommands(agent.id);
    const operation = useOperation(agent);
    const { showUpdate, maintenance, fresh, watched } = operation;
    const maintain = (action: 'install' | 'update', mode?: 'global') =>
        operation.start(action, () => commands.maintain(action, mode));
    const open = operation.open;
    const changeOpen = operation.changeOpen;
    const update = () => void maintain('update');
    const rescanning = commands.pending.has('rescan');
    const checkingMissing = commands.pending.has('rescanMissing');
    const action = operation.operation?.action ?? agent.maintenance?.action ?? 'update';
    // From the press until the end: the command on its way, or the daemon says it runs.
    const running = !fresh || maintenance?.state === 'running';
    const [configuringCustom, setConfiguringCustom] = useState(false);
    const isCustom = agent.id === 'custom' && Boolean(agent.custom);
    const installed = agent.status !== 'missing' && agent.status !== 'needs-runtime';
    const isOn = agent.enabled && installed;
    const showCustomForm = isCustom && (unconfigured ? configuringCustom : agent.enabled);
    const switchSelected = isCustom ? (unconfigured ? configuringCustom : agent.enabled) : isOn;
    const installing =
        (agent.maintenance?.state === 'running' && agent.maintenance.action === 'install') ||
        commands.pending.has('maintain:install') ||
        watched?.action === 'install';
    const canToggle = installed || isCustom || agent.status === 'missing';
    // A provider that is turned off says nothing of updates: they would only be noise on a card nobody uses.
    const showUpdates = agent.enabled;
    const usage = isOn ? agent.usage : undefined;
    const signedIn = agent.signIn?.status === 'signed-in';
    const alwaysShowSignIn =
        !signedIn && signInControlKind(agent, Boolean(terminals.signIns.get(agent.id)?.isRunning)) !== undefined;
    const updating =
        (agent.maintenance?.state === 'running' && agent.maintenance.action === 'update') ||
        watched?.action === 'update' ||
        commands.pending.has('maintain:update');
    // A CLI that updates itself is asked even when nothing says a newer version exists (no release list for it, or it could not be read): it knows.
    const uncheckedUpdateCommand =
        agent.enabled &&
        agent.canUpdate &&
        agent.maintenance?.state !== 'running' &&
        (!agent.release || agent.release.state === 'unknown')
            ? agent.updateCommand
            : undefined;
    const settings =
        agent.settings?.filter(
            setting =>
                ![COMMIT_MESSAGE_SETTING_ID, 'subagents', 'nativeWorkflows', 'promptSuggestions'].includes(setting.id)
        ) ?? [];

    return (
        <SettingsLayout.Card
            as="section"
            divided
            aria-label={agent.name}
            data-settings-search-id={`provider.${agent.id}`}
            className={styles.card}
        >
            <SettingsLayout.Block className={styles.identity}>
                <span className={styles.icon}>
                    <ProviderIcon agentId={agent.id} size={24} />
                </span>

                <div className={styles.who}>
                    <header className={styles.title}>
                        <Text variant="md" weight="medium" truncate title={agent.name}>
                            {agent.name}
                        </Text>
                        {agent.version && (
                            <Text variant="xs" color="secondary" className={styles.version}>{`v${agent.version}`}</Text>
                        )}
                        {showUpdates &&
                            !updating &&
                            (agent.release?.state === 'unknown' ||
                                agent.release?.state === 'current' ||
                                agent.release?.state === 'checking') && (
                                <Text as="span" variant="xs" color="secondary" className={styles.headerLink}>
                                    <Button
                                        variant="inline"
                                        isPending={rescanning || agent.release?.state === 'checking'}
                                        spinnerPlacement="start"
                                        onPress={() => void commands.rescan()}
                                    >
                                        {m.desktop_settings_provider_check_updates()}
                                    </Button>
                                </Text>
                            )}
                        {updating ? (
                            <Text as="span" variant="xs" color="secondary" role="status">
                                <Button variant="inline" onPress={open}>
                                    {m.desktop_updating()}
                                </Button>
                            </Text>
                        ) : showUpdates &&
                          agent.canUpdate &&
                          agent.release?.state === 'available' &&
                          agent.maintenance?.state !== 'running' ? (
                            <Text as="span" variant="xs">
                                <Tooltip content={updateHint(agent, agent.release.latestVersion)}>
                                    <Button variant="inline" color="secondary" onPress={update}>
                                        {m.desktop_settings_provider_update_available()}
                                    </Button>
                                </Tooltip>
                            </Text>
                        ) : showUpdates && agent.release?.state === 'available' && !agent.canUpdate ? (
                            agent.updateGuide ? (
                                <Text as="span" variant="xs" className={styles.headerLink}>
                                    <Tooltip
                                        content={m.desktop_settings_provider_version({
                                            version: agent.release.latestVersion,
                                        })}
                                    >
                                        <Button
                                            variant="inline"
                                            color="secondary"
                                            href={agent.updateGuide}
                                            target="_blank"
                                            rel="noreferrer"
                                        >
                                            <ArrowUpRight aria-hidden="true" />
                                            {m.desktop_settings_provider_update_instructions()}
                                        </Button>
                                    </Tooltip>
                                </Text>
                            ) : (
                                <Text variant="xs" color="secondary">
                                    {m.desktop_settings_provider_update_available_version({
                                        version: agent.release.latestVersion,
                                    })}
                                </Text>
                            )
                        ) : null}
                    </header>
                    {unconfigured ? (
                        <Text variant="sm" color="secondary">
                            {configuringCustom
                                ? m.desktop_settings_provider_command_needed()
                                : m.desktop_settings_provider_enable_command()}
                        </Text>
                    ) : (
                        <AccountLine agent={agent} />
                    )}
                </div>

                <div className={styles.actions}>
                    <SignInStatus session={agent.signInSession} />
                    <SettingsLayout.RowActions className={styles.actions} alwaysVisible={alwaysShowSignIn}>
                        {uncheckedUpdateCommand && (
                            <Tooltip
                                content={m.desktop_settings_provider_run_command({ command: uncheckedUpdateCommand })}
                            >
                                <Button
                                    variant="bordered"
                                    size="sm"
                                    isPending={commands.pending.has('maintain:update')}
                                    onPress={update}
                                >
                                    {m.desktop_update()}
                                </Button>
                            </Tooltip>
                        )}
                        {showUpdates &&
                            agent.updateGuide &&
                            !agent.canUpdate &&
                            (!agent.release || agent.release.state === 'unknown') && (
                                <LinkButton href={agent.updateGuide}>
                                    {m.desktop_settings_provider_update_instructions()}
                                </LinkButton>
                            )}
                        <SignInAction agent={agent} commands={commands} />
                    </SettingsLayout.RowActions>
                    <Switch
                        size="sm"
                        className={styles.switch}
                        isSelected={switchSelected}
                        isDisabled={!canToggle || installing || checkingMissing}
                        isPending={commands.pending.has('enabled') || installing || checkingMissing}
                        aria-label={m.desktop_use_name_in_clowdy({ name: agent.name })}
                        onChange={enabled => {
                            if (unconfigured && isCustom) {
                                setConfiguringCustom(enabled);
                                return;
                            }
                            if (installed || isCustom) {
                                void commands.setEnabled(enabled);
                                return;
                            }
                            if (!enabled) return;
                            void (async () => {
                                const checked = await commands.rescanAgent();
                                if (!checked) return;
                                const latest = checked.agent ?? agent;
                                const stillMissing = latest.status === 'missing' || latest.status === 'needs-runtime';
                                if (!stillMissing) {
                                    if (!latest.enabled) void commands.setEnabled(true);
                                    return;
                                }
                                openFormDialog({
                                    width: 440,
                                    component: (
                                        <MissingProviderDialog
                                            agent={latest}
                                            onInstall={() => {
                                                if (!latest.enabled) void commands.setEnabled(true);
                                                void maintain('install');
                                            }}
                                            onInstallGlobally={() => {
                                                if (!latest.enabled) void commands.setEnabled(true);
                                                void maintain('install', 'global');
                                            }}
                                        />
                                    ),
                                });
                            })();
                        }}
                    />
                </div>

                <AccountNotice agent={agent} className={styles.signIn} />
                {isOn && agent.custom && <CustomAgentCheck agent={agent} className={styles.signIn} />}
                {installed && agent.maintenanceNote && (
                    <Text variant="xs" color="secondary" className={styles.signIn}>
                        {agent.maintenanceNote}
                    </Text>
                )}
                {installed && agent.maintenanceUnavailable && (
                    <Text variant="xs" color="secondary" className={styles.signIn}>
                        {agent.maintenanceUnavailable}
                    </Text>
                )}
                {installing && (
                    <Text as="div" variant="xs" color="secondary" className={styles.signIn} role="status">
                        <Button variant="inline" onPress={open}>
                            {m.desktop_installing()}
                        </Button>
                    </Text>
                )}
                {agent.maintenance?.state === 'running' &&
                    agent.maintenance.action === 'install' &&
                    agent.maintenance.message && (
                        <Text variant="xs" color="secondary" className={styles.signIn}>
                            {agent.maintenance.message}
                        </Text>
                    )}
                {agent.maintenance?.state === 'failed' && (
                    <Alert color="danger" className={styles.signIn}>
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertDescription>{agent.maintenance.message}</AlertDescription>
                        {(agent.maintenance.terminal || agent.maintenance.log) && (
                            <AlertAction>
                                <Button variant="bordered" size="sm" onPress={open}>
                                    {m.desktop_settings_provider_show_output()}
                                </Button>
                            </AlertAction>
                        )}
                    </Alert>
                )}
                {showUpdates && agent.release?.state === 'available' && !agent.canUpdate && !agent.updateGuide && (
                    <Text variant="xs" color="secondary" className={styles.signIn}>
                        {m.desktop_settings_provider_update_method()}
                    </Text>
                )}
                {showUpdates && agent.release?.state === 'unknown' && (
                    <Text variant="xs" color="secondary" className={styles.signIn}>
                        {m.desktop_settings_provider_update_check_failed()}
                    </Text>
                )}
                <SignInPanel agent={agent} commands={commands} className={styles.signIn} />
                <SignInTerminalPanel agent={agent} commands={commands} />
            </SettingsLayout.Block>
            <OperationDialog
                name={`provider-update-${agent.id}`}
                title={`${action === 'install' ? 'Install' : 'Update'} ${agent.name}`}
                running={running}
                isOpen={showUpdate}
                onOpenChange={changeOpen}
                maintenance={maintenance}
            />

            {usage && usage.windows.length > 0 && (
                <SettingsLayout.Block>
                    <UsageBlock usage={usage} />
                </SettingsLayout.Block>
            )}

            {showCustomForm && <CustomAgent agent={unconfigured ? undefined : agent} />}

            {isOn && (settings.length > 0 || agent.contextLimit) && (
                <ProviderSettings
                    name={agent.name}
                    settings={settings}
                    contextLimit={agent.contextLimit}
                    commands={commands}
                />
            )}

            {!unconfigured && (
                <SettingsLayout.Block>
                    <ProviderAdvanced agent={agent} commands={commands} />
                </SettingsLayout.Block>
            )}
        </SettingsLayout.Card>
    );
}
