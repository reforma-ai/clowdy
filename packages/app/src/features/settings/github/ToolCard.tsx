import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as localizedMessages from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';

import { useRootStore } from '../../../stores';
import { daemonGitHub, useTargetTransport } from '../../../stores/daemonScope';
import { InstallActions } from '../providers/InstallActions';
import { OperationDialog } from '../providers/OperationDialog';
import providerStyles from '../providers/ProviderCard.module.css';
import { useOperation } from '../providers/useOperation';
import styles from './ToolCard.module.css';
import { ToolIcon } from './ToolIcon';

import type { GitHubTool, GitLabTool } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { WatchSource } from '../providers/operationWatch';
import type { ToolLine } from './gitHubView';

const TONE_COLOR = { default: undefined, muted: 'secondary', warning: 'warning' } as const;

/** The commands a tool card sends: the install of its program and a fresh read. `pending` holds the keys of the commands under way (`install:<id>`, `check`). */
export interface ToolCommands {
    pending: ReadonlySet<string>;
    // A method, so the GitHub block's commands, which take only `git` and `gh`, are ones too.
    install(tool: CardTool['id']): Promise<boolean>;
    check(): Promise<boolean>;
}

/** A program a tool card shows: `git` and `gh` of the GitHub block, `glab` of the GitLab one. */
export type CardTool = GitHubTool | GitLabTool;

export interface ToolCardProps {
    tool: CardTool;
    /** The card can show a CLI while running the installer for its prerequisite. */
    identity?: CardTool;
    installLabel?: string;
    installMenuItems?: ReactNode;
    /** What the card says of the program on its line. Absent: the name stands alone. */
    line?: ToolLine;
    commands: ToolCommands;
    /**
     * Where the watch of an install reads the program while the card is away, and the key of the watch: the GitHub block's setup by default. The GitLab block passes its own, so an install of
     * `glab` left running ends with its toast too.
     */
    watch?: { id: string; source: WatchSource };
    /** Buttons at the end of the first row, after the install's (Sign in). */
    actions?: ReactNode;
    /** Plates and notices under the first row, each spanning the card's width (`providerStyles.signIn`). */
    children?: ReactNode;
    /** Optional settings rows below the tool identity, separated by the card's dividers. */
    rows?: ReactNode;
}

/** The class a plate or a notice under the first row takes, so it spans the card as a provider's does. */
export const TOOL_NOTICE_CLASS = providerStyles.signIn;

function ToolIdentity({
    tool,
    versionLabel,
    line,
}: {
    tool: Pick<CardTool, 'id' | 'name'>;
    versionLabel?: string;
    line?: ToolLine;
}) {
    return (
        <>
            <span className={cn(providerStyles.icon, tool.id !== 'gh' && providerStyles.iconBadge)}>
                <ToolIcon tool={tool.id} />
            </span>
            <div className={providerStyles.who}>
                <header className={providerStyles.title}>
                    <Text variant="md" weight="medium" truncate title={tool.name}>
                        {tool.name}
                    </Text>
                    {versionLabel && (
                        <Text variant="xs" color="secondary" className={providerStyles.version}>
                            {versionLabel}
                        </Text>
                    )}
                </header>
                {line && (
                    <div className={styles.line}>
                        <Text variant="sm" color={TONE_COLOR[line.tone]} truncate title={line.text}>
                            {line.text}
                        </Text>
                    </div>
                )}
            </div>
        </>
    );
}

export function GitHubToolLoadingCard({
    tool = { id: 'gh', name: 'GitHub CLI' },
}: {
    tool?: Pick<CardTool, 'id' | 'name'>;
}) {
    return (
        <SettingsLayout.Card as="section" aria-label={tool.name} className={providerStyles.card}>
            <SettingsLayout.Block className={providerStyles.identity} role="status">
                <ToolIdentity
                    tool={tool}
                    versionLabel={localizedMessages.desktop_settings_git_checking_version()}
                    line={{ text: localizedMessages.desktop_settings_git_checking_sign_in(), tone: 'muted' }}
                />
            </SettingsLayout.Block>
        </SettingsLayout.Card>
    );
}

/**
 * One program of the GitHub block, drawn as a provider's card: the mark, the name over its status line, and at the end the install while it is missing and the card's own buttons. An
 * install that runs shows as a link to its window, one that failed as an alert with its output. The cards of Git and of `gh` are this one, so they look and behave alike.
 */
export const ToolCard = observer(function ToolCard({
    tool,
    identity = tool,
    installLabel,
    installMenuItems,
    line,
    commands,
    watch,
    actions,
    children,
    rows,
}: ToolCardProps) {
    const root = useRootStore();
    const github = daemonGitHub(root, useTargetTransport());
    const operation = useOperation(
        { id: watch?.id ?? `github:${tool.id}`, name: tool.name, maintenance: tool.maintenance },
        watch?.source ??
            (() => ({
                subject: tool.id === 'glab' ? undefined : github.setup?.[tool.id],
                ready: github.status === 'ready' && !!github.setup,
            }))
    );
    const { showUpdate, maintenance, fresh, watched } = operation;
    const installing =
        (tool.maintenance?.state === 'running' && tool.maintenance.action === 'install') ||
        commands.pending.has(`install:${tool.id}`) ||
        watched?.action === 'install';
    const failed = !tool.installed && tool.maintenance?.state === 'failed' ? tool.maintenance : undefined;
    const checking = commands.pending.has('check');

    return (
        <SettingsLayout.Card as="section" divided aria-label={identity.name} className={providerStyles.card}>
            <SettingsLayout.Block className={providerStyles.identity}>
                <ToolIdentity tool={identity} versionLabel={identity.version && `v${identity.version}`} line={line} />

                <div className={providerStyles.actions}>
                    {!tool.installed && (
                        <InstallActions
                            canInstall={!!tool.canInstall}
                            installCommand={tool.installCommand}
                            installGuide={tool.installGuide}
                            isRunning={tool.maintenance?.state === 'running'}
                            isPending={commands.pending.has(`install:${tool.id}`)}
                            isChecking={checking}
                            label={installLabel}
                            menuItems={installMenuItems}
                            fallbackTooltip={
                                installLabel ?? localizedMessages.desktop_settings_git_install_tool({ name: tool.name })
                            }
                            commandTooltip={command =>
                                localizedMessages.desktop_settings_git_run_install_command({ command })
                            }
                            onInstall={() => void operation.start('install', () => commands.install(tool.id))}
                            onCheckAgain={() => void commands.check()}
                        />
                    )}
                    {actions}
                </div>

                {!tool.installed && installing && (
                    <Text as="div" variant="xs" color="secondary" className={providerStyles.signIn} role="status">
                        <Button variant="inline" onPress={operation.open}>
                            {localizedMessages.desktop_installing()}
                        </Button>
                    </Text>
                )}
                {!tool.installed && tool.maintenance?.state === 'running' && tool.maintenance.message && (
                    <Text variant="xs" color="secondary" className={providerStyles.signIn}>
                        {tool.maintenance.message}
                    </Text>
                )}
                {failed && (
                    <Alert color="danger" className={providerStyles.signIn}>
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertDescription>{failed.message}</AlertDescription>
                        {(failed.terminal || failed.log) && (
                            <AlertAction>
                                <Button variant="bordered" size="sm" onPress={operation.open}>
                                    {localizedMessages.desktop_workspace_show_output()}
                                </Button>
                            </AlertAction>
                        )}
                    </Alert>
                )}
                {children}
            </SettingsLayout.Block>
            {rows}
            <OperationDialog
                name={`${tool.id === 'glab' ? 'gitlab' : 'github'}-install-${tool.id}`}
                title={localizedMessages.desktop_install_name({ name: tool.name })}
                running={!fresh || maintenance?.state === 'running'}
                isOpen={showUpdate}
                onOpenChange={operation.changeOpen}
                maintenance={maintenance}
            />
        </SettingsLayout.Card>
    );
});
