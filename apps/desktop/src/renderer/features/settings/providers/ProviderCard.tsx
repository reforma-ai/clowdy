import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import { AttentionCircle } from '@clowdy/icons/14';
import { COMMIT_MESSAGE_SETTING_ID } from '@clowdy/protocol';
import { useEffect, useMemo, useState } from 'react';

import { TerminalHost } from '../../terminal/TerminalHost';
import { TerminalSession } from '../../terminal/TerminalsStore';
import { useTerminalsStore } from '../../terminal/useTerminalsStore';
import { AccountLine, AccountNotice, SignInAction, SignInPanel, SignInTerminalPanel } from './Account';
import styles from './ProviderCard.module.css';
import { ProviderIcon } from './ProviderIcon';
import { PermissionPresets, ProviderAdvanced, ProviderSettings } from './ProviderSettings';
import { UsageBlock } from './UsageBlock';
import { useAgentCommands } from './useAgentCommands';

import type { AgentInfo } from '@clowdy/protocol';

/** What pressing Update does: the CLI's own command on a copy the person installed, a fresh copy of the release on one of Clowdy's own. */
function updateHint(agent: AgentInfo, version: string): string {
    return agent.updateCommand ? `Runs ${agent.updateCommand} to get version ${version}` : `Version ${version}`;
}

/**
 * One provider. Its first block is one row: the mark; the name over who is signed in; and at the end the button that reads the usage
 * again (not while a sign-in runs), the sign-in button and the switch. A running sign-in is a plate under that row, with Cancel.
 * Then what is left of its plan, its permission presets, its settings, and Advanced, each in a block of its own. A provider that is off or not installed shows
 * less, because there is nothing to sign in to or to read.
 */
export function ProviderCard({ agent }: { agent: AgentInfo }) {
    const commands = useAgentCommands(agent.id);
    const [showUpdate, setShowUpdate] = useState(false);
    const terminals = useTerminalsStore();
    const terminalInfo = agent.maintenance?.terminal;
    const terminal = useMemo(() => (terminalInfo ? new TerminalSession(terminalInfo) : undefined), [terminalInfo?.id]);
    useEffect(
        () => () => {
            terminal?.view?.dispose();
            if (terminal) terminal.view = undefined;
        },
        [terminal]
    );
    const update = async () => {
        setShowUpdate(true);
        if (!(await commands.maintain('update'))) setShowUpdate(false);
    };
    const installed = agent.status !== 'missing' && agent.status !== 'needs-runtime';
    const isOn = agent.enabled && installed;
    const usage = isOn ? agent.usage : undefined;
    const updating =
        (agent.maintenance?.state === 'running' && agent.maintenance.action === 'update') ||
        commands.pending.has('maintain:update');
    // A CLI that updates itself is asked even when nothing says a newer version exists (no release list for it, or it could not be read): it knows.
    const updateUnchecked =
        agent.canUpdate &&
        !!agent.updateCommand &&
        agent.maintenance?.state !== 'running' &&
        (!agent.release || agent.release.state === 'unknown');
    const settings =
        agent.settings?.filter(
            setting => ![COMMIT_MESSAGE_SETTING_ID, 'subagents', 'promptSuggestions'].includes(setting.id)
        ) ?? [];

    return (
        <SettingsLayout.Card as="section" divided aria-label={agent.name} className={styles.card}>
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
                        {!updating && (agent.release?.state === 'unknown' || agent.release?.state === 'current') && (
                            <Button
                                variant="inline"
                                isPending={commands.pending.has('rescan')}
                                onPress={() => void commands.rescan()}
                            >
                                Check for updates
                            </Button>
                        )}
                        {agent.release?.state === 'checking' && !updating && (
                            <Text variant="xs" color="secondary" role="status">
                                Checking for updates
                            </Text>
                        )}
                        {updating ? (
                            <span role="status">
                                <Button variant="inline" onPress={() => setShowUpdate(true)}>
                                    Updating
                                </Button>
                            </span>
                        ) : agent.canUpdate &&
                          agent.release?.state === 'available' &&
                          agent.maintenance?.state !== 'running' ? (
                            <Text as="span" variant="xs">
                                <Tooltip content={updateHint(agent, agent.release.latestVersion)}>
                                    <Button variant="inline" color="primary" onPress={update}>
                                        Update available
                                    </Button>
                                </Tooltip>
                            </Text>
                        ) : agent.release?.state === 'available' && !agent.canUpdate ? (
                            agent.updateGuide ? (
                                <Text as="span" variant="xs">
                                    <Tooltip content={`Version ${agent.release.latestVersion}`}>
                                        <Button
                                            variant="inline"
                                            color="primary"
                                            href={agent.updateGuide}
                                            target="_blank"
                                            rel="noreferrer"
                                        >
                                            Update instructions
                                        </Button>
                                    </Tooltip>
                                </Text>
                            ) : (
                                <Text
                                    variant="xs"
                                    color="secondary"
                                >{`Update available: ${agent.release.latestVersion}`}</Text>
                            )
                        ) : null}
                    </header>
                    <AccountLine agent={agent} />
                </div>

                <div className={styles.actions}>
                    {updateUnchecked && (
                        <Tooltip content={`Runs ${agent.updateCommand}`}>
                            <Button
                                variant="bordered"
                                size="sm"
                                isPending={commands.pending.has('maintain:update')}
                                onPress={update}
                            >
                                Update
                            </Button>
                        </Tooltip>
                    )}
                    {agent.canInstall && agent.maintenance?.state !== 'running' && (
                        <Tooltip
                            content={
                                agent.installCommand
                                    ? `Downloads and runs the vendor's installer, ${agent.installCommand}`
                                    : 'Installs a copy for Clowdy'
                            }
                        >
                            <Button
                                variant="filled"
                                color="primary"
                                size="sm"
                                isPending={commands.pending.has('maintain:install')}
                                onPress={async () => {
                                    setShowUpdate(true);
                                    if (!(await commands.maintain('install'))) setShowUpdate(false);
                                }}
                            >
                                {agent.installLabel ?? 'Install'}
                            </Button>
                        </Tooltip>
                    )}
                    {agent.installGuide && (
                        <>
                            <Button
                                variant="bordered"
                                size="sm"
                                href={agent.installGuide}
                                target="_blank"
                                rel="noreferrer"
                            >
                                Open installation guide
                            </Button>
                            <Button
                                variant="bordered"
                                size="sm"
                                isPending={commands.pending.has('rescan')}
                                onPress={() => void commands.rescan()}
                            >
                                Check again
                            </Button>
                        </>
                    )}
                    {agent.updateGuide && !agent.canUpdate && (!agent.release || agent.release.state === 'unknown') && (
                        <Button variant="bordered" size="sm" href={agent.updateGuide} target="_blank" rel="noreferrer">
                            Update instructions
                        </Button>
                    )}
                    <SignInAction agent={agent} commands={commands} />
                    <Switch
                        size="sm"
                        className={styles.switch}
                        isSelected={isOn}
                        isDisabled={!installed}
                        isPending={commands.pending.has('enabled')}
                        aria-label={`Use ${agent.name} in Clowdy`}
                        onChange={enabled => void commands.setEnabled(enabled)}
                    />
                </div>

                <AccountNotice agent={agent} className={styles.signIn} />
                {agent.maintenanceNote && (
                    <Text variant="xs" color="secondary" className={styles.signIn}>
                        {agent.maintenanceNote}
                    </Text>
                )}
                {agent.maintenanceUnavailable && (
                    <Text variant="xs" color="secondary" className={styles.signIn}>
                        {agent.maintenanceUnavailable}
                    </Text>
                )}
                {agent.maintenance?.state === 'running' && agent.maintenance.action === 'install' && (
                    <div className={styles.signIn} role="status">
                        <Button variant="inline" onPress={() => setShowUpdate(true)}>
                            Installing
                        </Button>
                    </div>
                )}
                {agent.maintenance?.state === 'running' &&
                    agent.maintenance.action === 'install' &&
                    agent.maintenance.message && (
                        <Text variant="xs" color="secondary" className={styles.signIn}>
                            {agent.maintenance.message}
                        </Text>
                    )}
                {agent.maintenance?.state === 'done' && agent.maintenance.message && (
                    <Text variant="xs" color="secondary" className={styles.signIn} role="status">
                        {agent.maintenance.message}
                    </Text>
                )}
                {agent.maintenance?.state === 'failed' && (
                    <Alert color="danger" className={styles.signIn}>
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertDescription>{agent.maintenance.message}</AlertDescription>
                    </Alert>
                )}
                {agent.release?.state === 'available' && !agent.canUpdate && !agent.updateGuide && (
                    <Text variant="xs" color="secondary" className={styles.signIn}>
                        Update using the method that installed this client
                    </Text>
                )}
                {agent.release?.state === 'unknown' && (
                    <Text variant="xs" color="secondary" className={styles.signIn}>
                        Could not check for updates in the selected environment
                    </Text>
                )}
                {agent.installGuide && (
                    <Text variant="xs" color="secondary" className={styles.signIn}>
                        Install in the selected environment, then check again
                    </Text>
                )}
                <SignInPanel agent={agent} commands={commands} className={styles.signIn} />
                <SignInTerminalPanel agent={agent} commands={commands} />
            </SettingsLayout.Block>
            <Dialog
                name={`provider-update-${agent.id}`}
                width={720}
                isOpen={showUpdate}
                onOpenChange={setShowUpdate}
                closeButton
                closeOnEscape
                clickOut
            >
                <DialogLayout
                    title={`${agent.maintenance?.action === 'install' ? 'Install' : 'Update'} ${agent.name}`}
                    actions={
                        terminal?.isRunning && agent.maintenance?.state === 'running' ? (
                            <Button
                                variant="bordered"
                                size="sm"
                                onPress={() => {
                                    setShowUpdate(false);
                                    void terminals.close(terminal);
                                }}
                            >
                                Cancel
                            </Button>
                        ) : undefined
                    }
                >
                    {terminal ? (
                        <div className={styles.operationTerminal}>
                            <TerminalHost session={terminal} onGone={() => terminals.forget(terminal)} />
                        </div>
                    ) : (
                        <Text variant="sm" color="secondary" wrap="anywhere" className={styles.updateLog}>
                            {agent.maintenance?.log || agent.maintenance?.message || 'Starting operation'}
                        </Text>
                    )}
                    {agent.maintenance?.state !== 'running' && agent.maintenance?.message && (
                        <Text variant="sm" color={agent.maintenance.state === 'failed' ? 'danger' : 'secondary'}>
                            {agent.maintenance.message}
                        </Text>
                    )}
                </DialogLayout>
            </Dialog>

            {usage && (
                <SettingsLayout.Block>
                    <UsageBlock usage={usage} />
                </SettingsLayout.Block>
            )}

            {(agent.permissions?.presets.length ?? 0) > 0 && (
                <SettingsLayout.Block data-dim={!isOn || undefined} className={styles.settings}>
                    <PermissionPresets agent={agent} commands={commands} />
                </SettingsLayout.Block>
            )}

            {settings.length > 0 && (
                <SettingsLayout.Block data-dim={!isOn || undefined} className={styles.settings}>
                    <ProviderSettings name={agent.name} settings={settings} commands={commands} />
                </SettingsLayout.Block>
            )}

            <SettingsLayout.Block data-dim={!isOn || undefined} className={styles.settings}>
                <ProviderAdvanced agent={agent} commands={commands} />
            </SettingsLayout.Block>
        </SettingsLayout.Card>
    );
}
