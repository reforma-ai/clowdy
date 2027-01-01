import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { when } from 'mobx';
import { observer } from 'mobx-react-lite';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { confirmToolLicense } from '../../shared/confirmToolLicense';
import { displayError, i18nDaemon } from '../../shared/i18nDaemon';
import { LinkButton } from '../../shared/LinkButton';
import { useRootStore } from '../../stores';
import { deviceToolOperationId } from '../../stores/DeviceToolsStore';
import { useOperation } from '../settings/providers/useOperation';
import { perform } from './commands';
import styles from './WorkspaceSetupActions.module.css';

import type { Transport } from '../../daemon/transport';

const OperationDialog = lazy(() =>
    import('../settings/providers/OperationDialog').then(module => ({ default: module.OperationDialog }))
);

/** The failed turn stays in place, including when installing its missing program and retrying it. */
export const WorkspaceSetupActions = observer(function WorkspaceSetupActions({
    chatId,
    canContinue,
    missingProgram,
    failureOf,
    transport,
}: {
    chatId: string;
    canContinue: boolean;
    missingProgram?: string;
    /** Names the failure the chat stands at, and nothing once it runs, was archived or is gone. */
    failureOf: () => string | undefined;
    transport: Transport;
}) {
    const root = useRootStore();
    const tools = root.toolsFor(transport);
    const daemonId = root.daemonIdForTransport(transport);
    const canInstall =
        transport.capabilities?.deviceTools === true &&
        root
            .availableCreateMachines({ ownerOnly: true, preferredDaemonId: daemonId })
            .some(device => device.daemonId === daemonId);
    const tool = tools.tools?.find(candidate => candidate.programs.includes(missingProgram ?? ''));
    const [pending, setPending] = useState<'retry' | 'continue' | 'install'>();
    const [installError, setInstallError] = useState('');
    const busy = useRef(false);
    const operation = useOperation(
        {
            id: tool ? deviceToolOperationId(tool.id) : 'tool:unknown',
            name: tool?.name ?? '',
            maintenance: tool?.maintenance,
        },
        () => ({ subject: tools.tools?.find(candidate => candidate.id === tool?.id), ready: tools.status === 'ready' }),
        transport
    );

    useEffect(() => {
        if (canInstall && missingProgram) void tools.refresh();
    }, [tools, canInstall, missingProgram]);

    const run = async (action: 'retry' | 'continue') => {
        if (busy.current) return;
        busy.current = true;
        setPending(action);
        try {
            await perform(
                root,
                {
                    type: 'chat.retrySetup',
                    chatId,
                    ...(action === 'continue' && { skipFailed: true as const }),
                },
                daemonId
            );
        } finally {
            busy.current = false;
            setPending(undefined);
        }
    };

    const install = async (licenseAccepted?: boolean) => {
        if (!tool || busy.current) return;
        setInstallError('');
        const failure = failureOf();
        let accepted = false;
        await operation.start('install', async () => {
            busy.current = true;
            setPending('install');
            try {
                await tools.install(tool.id, licenseAccepted);
                accepted = true;
                return true;
            } catch (error) {
                const message = displayError(error);
                setInstallError(message);
                toast.error({ message });
                return false;
            } finally {
                busy.current = false;
                setPending(undefined);
            }
        });
        if (!accepted) return;
        // This press alone follows its install to a retry, even when the user leaves the card meanwhile. A chat that has moved on since is left alone.
        let settled = false;
        let unregister: (() => void) | undefined;
        const stop = when(
            () => {
                const current = tools.tools?.find(candidate => candidate.id === tool.id);
                return tools.status === 'ready' && current?.maintenance?.state !== 'running';
            },
            () => {
                settled = true;
                unregister?.();
                const current = tools.tools?.find(candidate => candidate.id === tool.id);
                if (!current?.installed || current.maintenance?.state !== 'done') return;
                if (failure !== undefined && failureOf() === failure) void run('retry');
            }
        );
        if (!settled) unregister = root.onDispose(stop);
    };

    const installing = pending === 'install' || tool?.maintenance?.state === 'running' || !!operation.watched;
    const missingTool = canInstall && tool && !tool.installed && !tool.ignored ? tool : undefined;
    const offersInstall = missingTool?.canInstall;
    const failed = tool?.maintenance?.state === 'failed' ? tool.maintenance : undefined;
    return (
        <>
            {missingTool?.note && (
                <Text className={styles.notice} variant="sm" color="secondary">
                    {i18nDaemon(missingTool.note, missingTool.noteMessage)}
                </Text>
            )}
            {installing && tool && (
                <Text className={styles.notice} variant="sm" color="secondary" role="status">
                    {m.desktop_installing()} {tool.name}
                    {tool.maintenance?.message && `: ${tool.maintenance.message}`}
                </Text>
            )}
            {(installError || failed?.message) && (
                <Text className={styles.notice} variant="sm" color="danger">
                    {installError || failed?.message}
                </Text>
            )}
            {canContinue && (
                <Button
                    size="sm"
                    variant="bordered"
                    isPending={pending === 'continue'}
                    isDisabled={installing || pending === 'retry'}
                    onPress={() => void run('continue')}
                >
                    {m.desktop_worktree_step_continue_anyway()}
                </Button>
            )}
            <div className={styles.primaryActions}>
                {missingTool && !missingTool.canInstall && missingTool.installGuide && (
                    <LinkButton href={missingTool.installGuide}>{m.desktop_provider_guide_open()}</LinkButton>
                )}
                {(installing || failed) && (
                    <Button size="sm" onPress={operation.open}>
                        {m.desktop_workspace_show_output()}
                    </Button>
                )}
                <Button
                    size="sm"
                    color={offersInstall ? undefined : 'contrast'}
                    isPending={pending === 'retry'}
                    isDisabled={installing || pending === 'continue'}
                    onPress={() => void run('retry')}
                >
                    {m.desktop_try_again()}
                </Button>
                {offersInstall && tool && (
                    <Button
                        size="sm"
                        color="contrast"
                        isPending={installing}
                        isDisabled={!!pending}
                        onPress={() => confirmToolLicense(tool, accepted => void install(accepted))}
                    >
                        {m.desktop_install_name({ name: tool.name })}
                    </Button>
                )}
            </div>
            {operation.showUpdate && (
                <PlaceTransportProvider value={transport}>
                    <Suspense fallback={null}>
                        <OperationDialog
                            name={`setup-install-${tool?.id}`}
                            title={m.desktop_install_name({ name: tool?.name ?? '' })}
                            running={!operation.fresh || operation.maintenance?.state === 'running'}
                            isOpen={operation.showUpdate}
                            onOpenChange={operation.changeOpen}
                            maintenance={operation.maintenance}
                            onRetry={() => tool && confirmToolLicense(tool, accepted => void install(accepted))}
                        />
                    </Suspense>
                </PlaceTransportProvider>
            )}
        </>
    );
});
