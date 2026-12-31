import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { FileIcon } from '@clowdy/components/FileIcon';
import { GridList, GridListItem, RowControls } from '@clowdy/components/List';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Check, ChevronDown, ChevronRight, CodeBraces, CodeSlash, Search } from '@clowdy/icons/14';
import { Apple, Github, Gitlab } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { confirmToolLicense } from '../../shared/confirmToolLicense';
import { displayError, i18nDaemon } from '../../shared/i18nDaemon';
import { useRootStore } from '../../stores';
import { deviceToolOperationId } from '../../stores/DeviceToolsStore';
import { useTargetTransport } from '../../stores/daemonScope';
import styles from './DeveloperToolsPage.module.css';
import { groupDeveloperTools, sortDeveloperTools } from './developerToolGroups';
import { InstallActions } from './providers/InstallActions';
import { OperationDialog } from './providers/OperationDialog';
import { useOperation } from './providers/useOperation';
import { ReadFailed } from './ReadFailed';

import type { DeviceTool, DeviceToolId } from '@clowdy/protocol';

/** A file whose icon in the file tree is the logo of the tool. */
const LOGO_FILE: Partial<Record<DeviceToolId, string>> = {
    node: '.nvmrc',
    bun: 'bun.lock',
    pnpm: 'pnpm-lock.yaml',
    python: 'main.py',
    uv: 'uv.lock',
    java: 'Main.java',
    go: 'main.go',
    rust: 'main.rs',
    docker: 'Dockerfile',
    git: '.gitignore',
    cocoapods: 'Podfile',
    android: 'app.apk',
    flutter: 'main.dart',
    ruby: 'main.rb',
    php: 'index.php',
    dotnet: 'Program.cs',
};

function ToolMark({ tool }: { tool: DeviceTool }) {
    const file = LOGO_FILE[tool.id];
    if (file) return <FileIcon path={file} kind="file" className={styles.logo} />;
    if (tool.id === 'xcode') return <Apple size={20} />;
    if (tool.id === 'gh') return <Github size={20} />;
    if (tool.id === 'glab') return <Gitlab size={20} />;
    if (tool.id === 'ripgrep') return <Search size={20} />;
    if (tool.id === 'jq') return <CodeBraces size={20} />;
    return <CodeSlash size={20} />;
}

const ToolRow = observer(function ToolRow({ tool }: { tool: DeviceTool }) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const store = root.toolsFor(transport);
    const [pending, setPending] = useState(false);
    const operation = useOperation(
        { id: deviceToolOperationId(tool.id), name: tool.name, maintenance: tool.maintenance },
        () => ({ subject: store.tools?.find(item => item.id === tool.id), ready: store.status === 'ready' })
    );
    const running = tool.maintenance?.state === 'running' || !!operation.watched;
    const failed = !tool.installed && tool.maintenance?.state === 'failed' ? tool.maintenance : undefined;
    const send = async (action: () => Promise<unknown>) => {
        setPending(true);
        try {
            await action();
            return true;
        } catch (error) {
            toast.error({ title: tool.name, message: displayError(error) });
            return false;
        } finally {
            setPending(false);
        }
    };
    const install = () =>
        confirmToolLicense(
            tool,
            accepted => void operation.start('install', () => send(() => store.install(tool.id, accepted)))
        );
    const sourceControl = tool.id === 'git' || tool.id === 'gh' || tool.id === 'glab';
    // A note takes the place of "Not installed": the buttons of the row already say that, and the note says why or what to know first.
    const line = running
        ? tool.maintenance?.message || m.desktop_installing()
        : failed?.message ||
          (tool.ignored
              ? m.desktop_tools_ignored()
              : tool.installed
                ? tool.version || m.desktop_tools_installed()
                : tool.note
                  ? i18nDaemon(tool.note, tool.noteMessage)
                  : m.desktop_connections_not_installed());

    return (
        <div className={styles.row} data-tool={tool.id}>
            <span className={styles.mark} aria-hidden="true">
                <ToolMark tool={tool} />
            </span>
            <div className={styles.body}>
                <div className={styles.title}>
                    <Text variant="sm" weight="medium">
                        {tool.name}
                    </Text>
                    {tool.required && (
                        <Chip size="xs" className={styles.required}>
                            {m.desktop_tools_required()}
                        </Chip>
                    )}
                    {tool.installed && <Check size={14} className={styles.installed} aria-hidden="true" />}
                </div>
                <Text variant="xs" color={failed ? 'danger' : 'secondary'} wrap="anywhere" whitespace="normal">
                    {line}
                </Text>
                {tool.installed && tool.maintenance?.state === 'done' && tool.maintenance.message && (
                    <Text variant="xs" color="secondary" wrap="anywhere" whitespace="pre-wrap">
                        {tool.maintenance.message}
                    </Text>
                )}
            </div>
            <RowControls className={styles.actions}>
                {running ? (
                    <Button size="sm" onPress={operation.open}>
                        {m.desktop_tools_installing_output()}
                    </Button>
                ) : tool.ignored ? (
                    <Button size="sm" isPending={pending} onPress={() => void send(() => store.ignore(tool.id, false))}>
                        {m.desktop_tools_stop_ignoring()}
                    </Button>
                ) : !tool.installed ? (
                    <>
                        {failed && (failed.log || failed.terminal) && (
                            <Button size="sm" variant="bordered" onPress={operation.open}>
                                {m.desktop_workspace_show_output()}
                            </Button>
                        )}
                        <InstallActions
                            canInstall={!!tool.canInstall}
                            installCommand={tool.installCommand}
                            installGuide={tool.installGuide}
                            {...(tool.id === 'xcode' && {
                                guideLabel: m.desktop_tools_open_app_store(),
                                guideIcon: <Apple size={14} aria-hidden="true" />,
                            })}
                            isPending={pending}
                            isChecking={store.status === 'loading'}
                            fallbackTooltip={m.desktop_tools_install_for_user()}
                            commandTooltip={command => m.desktop_settings_git_run_install_command({ command })}
                            onInstall={install}
                            onCheckAgain={() => void store.refresh()}
                        />
                        <Button
                            size="sm"
                            variant="bordered"
                            isDisabled={pending}
                            onPress={() => void send(() => store.ignore(tool.id, true))}
                        >
                            {m.desktop_tools_ignore()}
                        </Button>
                    </>
                ) : sourceControl ? (
                    <Button size="sm" variant="bordered" onPress={() => root.ui.showSettingsPage('source-control')}>
                        {m.desktop_tools_manage_in_source_control()}
                    </Button>
                ) : null}
            </RowControls>
            <OperationDialog
                name={`device-tool-install-${tool.id}`}
                title={m.desktop_install_name({ name: tool.name })}
                running={!operation.fresh || operation.maintenance?.state === 'running'}
                isOpen={operation.showUpdate}
                onOpenChange={operation.changeOpen}
                maintenance={operation.maintenance}
                onRetry={tool.canInstall ? install : undefined}
            />
        </div>
    );
});

/** The developer tools of the device chosen in Settings, with its own installs and ignored reminders. */
export const DeveloperToolsPage = observer(function DeveloperToolsPage({
    headerTarget,
}: {
    /** Where the page's own action goes, at the end of the title's line. */
    headerTarget: HTMLElement | null;
}) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const store = root.toolsFor(transport);
    const supported = transport.capabilities?.deviceTools === true;
    const [showIgnored, setShowIgnored] = useState(false);
    const [checking, setChecking] = useState(false);
    const checkAgain = async () => {
        setChecking(true);
        await store.refresh();
        setChecking(false);
    };

    useEffect(() => {
        if (!supported) return;
        const read = () => void store.refresh();
        read();
        window.addEventListener('focus', read);
        return () => window.removeEventListener('focus', read);
    }, [store, supported]);

    if (!supported || store.status === 'unsupported')
        return (
            <SettingsLayout.Page>
                <SettingsLayout.EmptyCard label={m.desktop_tools_unsupported()} />
            </SettingsLayout.Page>
        );

    const tools = store.tools ?? [];
    const groups = groupDeveloperTools(tools.filter(tool => !tool.ignored));
    const ignored = sortDeveloperTools(tools.filter(tool => tool.ignored));

    return (
        <SettingsLayout.Page description={m.desktop_tools_description()}>
            {headerTarget &&
                createPortal(
                    <Button
                        size="sm"
                        isPending={checking || store.status === 'loading'}
                        onPress={() => void checkAgain()}
                    >
                        {m.desktop_connections_check_again()}
                    </Button>,
                    headerTarget
                )}
            {store.status === 'failed' && <ReadFailed message={store.error} onRetry={() => void store.refresh()} />}
            {!store.tools && store.status !== 'failed' && <SettingsLayout.Loading label={m.desktop_tools_checking()} />}
            {groups.map(group => (
                <SettingsLayout.Section key={group.id} title={group.title()} searchId={`developer-tools.${group.id}`}>
                    <SettingsLayout.Card divided={false} className={styles.card}>
                        <GridList
                            aria-label={group.title()}
                            selectionMode="none"
                            keyboardNavigationBehavior="tab"
                            className={styles.list}
                        >
                            {group.tools.map(tool => (
                                <GridListItem key={tool.id} id={tool.id} textValue={tool.name}>
                                    <Slot slot="label" as="div">
                                        <ToolRow tool={tool} />
                                    </Slot>
                                </GridListItem>
                            ))}
                        </GridList>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            ))}
            {ignored.length > 0 && (
                <SettingsLayout.Card divided={false} className={styles.card}>
                    <GridList
                        aria-label={m.desktop_tools_ignored()}
                        selectionMode="none"
                        keyboardNavigationBehavior="tab"
                        className={styles.list}
                    >
                        <GridListItem
                            id="ignored"
                            textValue={m.desktop_tools_ignored()}
                            expanded={showIgnored}
                            onAction={() => setShowIgnored(value => !value)}
                        >
                            <Slot slot="label" as="div" className={styles.fold}>
                                <span className={styles.mark}>{showIgnored ? <ChevronDown /> : <ChevronRight />}</span>
                                <Text variant="sm">{m.desktop_tools_ignored_count({ count: ignored.length })}</Text>
                            </Slot>
                        </GridListItem>
                        {showIgnored &&
                            ignored.map(tool => (
                                <GridListItem key={tool.id} id={tool.id} textValue={tool.name}>
                                    <Slot slot="label" as="div">
                                        <ToolRow tool={tool} />
                                    </Slot>
                                </GridListItem>
                            ))}
                    </GridList>
                </SettingsLayout.Card>
            )}
        </SettingsLayout.Page>
    );
});
