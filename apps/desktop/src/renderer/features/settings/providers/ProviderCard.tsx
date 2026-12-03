import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem } from '@clowdy/components/List';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import { AttentionCircle } from '@clowdy/icons/14';
import { COMMIT_MESSAGE_SETTING_ID } from '@clowdy/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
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

type Action = 'install' | 'update';

/**
 * The install or update this card started, or opened while it ran. `accepted`: the daemon took the command, so from now on `agent.maintenance` is this operation's and not what
 * an earlier one left there (the app fetches the agents as new objects each time, so an old result looks new). `watching`: it has not ended, so its end closes the window with a toast.
 */
interface Operation {
    id: number;
    action: Action;
    accepted: boolean;
    watching: boolean;
}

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
    const root = useRootStore();
    const [showUpdate, setShowUpdate] = useState(false);
    const [operation, setOperation] = useState<Operation>();
    const operationId = useRef(0);
    const starting = useRef(false);
    const reported = useRef(0);
    const terminals = useTerminalsStore();
    // Until the daemon has taken the command the card knows nothing of the operation: what it holds is the last one's, which the window must not show.
    const fresh = !operation || operation.accepted;
    const maintenance = fresh ? agent.maintenance : undefined;
    const terminalInfo = maintenance?.terminal;
    const terminal = useMemo(() => (terminalInfo ? new TerminalSession(terminalInfo) : undefined), [terminalInfo?.id]);
    useEffect(
        () => () => {
            terminal?.view?.dispose();
            if (terminal) terminal.view = undefined;
        },
        [terminal]
    );
    // An operation that ended well closes its window and says what it came to; one that failed leaves the window open with its output. It reads the store, not
    // the props: the card is drawn again after the agents were fetched, but the press that marks the operation taken can be drawn first, with the agent as it was.
    useEffect(() => {
        const latest = root.agents.find(candidate => candidate.id === agent.id);
        const ended = latest?.maintenance;
        if (!latest || !operation?.watching || !operation.accepted || reported.current === operation.id) return;
        if (!ended || ended.action !== operation.action || ended.state === 'running') return;
        reported.current = operation.id;
        setOperation({ ...operation, watching: false });
        if (ended.state === 'failed') return;
        setShowUpdate(false);
        toast.success({
            title: latest.name,
            message:
                ended.message ||
                (operation.action === 'update'
                    ? `Updated${latest.version ? ` to ${latest.version}` : ''}`
                    : `Installed${latest.version ? ` ${latest.version}` : ''}`),
        });
    }, [root, operation, agent.id, agent.maintenance]);
    const begin = (action: Action, accepted: boolean) => {
        const id = ++operationId.current;
        setOperation({ id, action, accepted, watching: true });
        setShowUpdate(true);
        return id;
    };
    const maintain = async (action: Action, mode?: 'global') => {
        // One at a time: a second press while the first is on its way, or while one runs, must not replace it, nor close its window if the daemon refuses it.
        if (starting.current || agent.maintenance?.state === 'running') return;
        starting.current = true;
        const id = begin(action, false);
        const taken = await commands.maintain(action, mode);
        starting.current = false;
        if (taken) setOperation(current => (current?.id === id ? { ...current, accepted: true } : current));
        else {
            setOperation(current => (current?.id === id ? undefined : current));
            setShowUpdate(false);
        }
    };
    /** Shows the window of the operation that runs; one the card did not start (another window's, or a bulk update's) is watched from here on. */
    const open = () => {
        if (agent.maintenance?.state === 'running' && !operation?.watching) begin(agent.maintenance.action, true);
        else setShowUpdate(true);
    };
    const update = () => void maintain('update');
    const rescanning = commands.pending.has('rescan');
    const action = operation?.action ?? agent.maintenance?.action ?? 'update';
    // From the press until the end: the command on its way, or the daemon says it runs.
    const running = !fresh || maintenance?.state === 'running';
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
                        {!updating &&
                            (agent.release?.state === 'unknown' ||
                                agent.release?.state === 'current' ||
                                agent.release?.state === 'checking') && (
                                <Text as="span" variant="xs" color="secondary" className={styles.checkUpdates}>
                                    <Button
                                        variant="inline"
                                        isPending={rescanning || agent.release?.state === 'checking'}
                                        spinnerPlacement="start"
                                        onPress={() => void commands.rescan()}
                                    >
                                        Check for updates
                                    </Button>
                                </Text>
                            )}
                        {updating ? (
                            <Text as="span" variant="xs" color="secondary" role="status">
                                <Button variant="inline" onPress={open}>
                                    Updating
                                </Button>
                            </Text>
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
                    {(agent.canInstall || agent.canInstallGlobally) && agent.maintenance?.state !== 'running' && (
                        <SplitButton
                            variant="filling"
                            color="contrast"
                            size="sm"
                            isDisabled={!agent.canInstall}
                            isPending={commands.pending.has('maintain:install')}
                            spinnerPlacement="start"
                            onPress={() => void maintain('install')}
                            tooltip={
                                agent.installCommand
                                    ? `Downloads and runs the vendor's installer, ${agent.installCommand}`
                                    : 'Installs a copy for Clowdy'
                            }
                            menuLabel="More installation actions"
                            menuIcon={rescanning ? <Spinner size="inherit" aria-hidden="true" /> : undefined}
                            menu={
                                <Menu aria-label="Installation actions" size="sm">
                                    {agent.canInstallGlobally && (
                                        <MenuItem
                                            text="Install globally"
                                            onAction={() => void maintain('install', 'global')}
                                        />
                                    )}
                                    {agent.installGuide && (
                                        <MenuItem
                                            href={agent.installGuide}
                                            target="_blank"
                                            rel="noreferrer"
                                            text="Open installation guide"
                                        />
                                    )}
                                    <MenuItem
                                        text="Check again"
                                        isDisabled={rescanning}
                                        onAction={() => void commands.rescan()}
                                    />
                                </Menu>
                            }
                        >
                            Install
                        </SplitButton>
                    )}
                    {!agent.canInstall && !agent.canInstallGlobally && agent.installGuide && (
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
                                isPending={rescanning}
                                spinnerPlacement="start"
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
                    <Text as="div" variant="xs" color="secondary" className={styles.signIn} role="status">
                        <Button variant="inline" onPress={open}>
                            Installing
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
                                    Show output
                                </Button>
                            </AlertAction>
                        )}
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
                    title={`${action === 'install' ? 'Install' : 'Update'} ${agent.name}`}
                    description={
                        running ? (
                            <span className={styles.operationStatus}>
                                <Spinner size="xs" aria-hidden="true" />
                                {action === 'install' ? 'Installing…' : 'Updating…'}
                            </span>
                        ) : undefined
                    }
                    actions={
                        terminal?.isRunning && maintenance?.state === 'running' ? (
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
                            {maintenance?.log || maintenance?.message || 'Starting operation'}
                        </Text>
                    )}
                    {maintenance && maintenance.state !== 'running' && maintenance.message && (
                        <Text variant="sm" color={maintenance.state === 'failed' ? 'danger' : 'secondary'}>
                            {maintenance.message}
                        </Text>
                    )}
                </DialogLayout>
            </Dialog>

            {usage && usage.windows.length > 0 && (
                <SettingsLayout.Block>
                    <UsageBlock usage={usage} />
                </SettingsLayout.Block>
            )}

            {isOn && (agent.permissions?.presets.length ?? 0) > 0 && (
                <SettingsLayout.Block>
                    <PermissionPresets agent={agent} commands={commands} />
                </SettingsLayout.Block>
            )}

            {isOn && settings.length > 0 && (
                <SettingsLayout.Block>
                    <ProviderSettings name={agent.name} settings={settings} commands={commands} />
                </SettingsLayout.Block>
            )}

            <SettingsLayout.Block>
                <ProviderAdvanced agent={agent} commands={commands} />
            </SettingsLayout.Block>
        </SettingsLayout.Card>
    );
}
