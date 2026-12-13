import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useState } from 'react';

import { TransportError } from '../../../daemon/transport';
import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import styles from './RecommendedSkill.module.css';

const activeInstalls = new WeakSet<object>();
const installListeners = new Set<(transport: object, success: boolean) => void>();

type Status = import('@clowdy/protocol').BriefbackStatus;
type State =
    | { kind: 'loading' }
    | { kind: 'failed'; message?: string; installationError?: boolean }
    | { kind: 'ready'; status: Status; error?: string };

export function RecommendedSkill({ onInstalled, revision }: { onInstalled: () => void; revision: number }) {
    const { transport } = useRootStore();
    const [state, setState] = useState<State>({ kind: 'loading' });
    const [installing, setInstalling] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [updateAttempt, setUpdateAttempt] = useState(0);
    const [updateResult, setUpdateResult] = useState<{
        fingerprint: string;
        value: 'checking' | 'up-to-date' | 'update-available' | 'unknown';
    }>();

    const installed =
        state.kind === 'ready' && state.status.copies.length === 2 && state.status.copies.every(copy => copy.installed);
    const backups = state.kind === 'ready' ? state.status.backups : undefined;
    const needsRecovery = !!backups?.length;
    const unsupported = state.kind === 'ready' && backups === undefined;
    const fingerprint =
        installed && state.kind === 'ready' && !needsRecovery && !unsupported ? state.status.fingerprint : undefined;
    const update = updateResult && fingerprint === updateResult.fingerprint ? updateResult.value : 'checking';

    useEffect(() => {
        const listener = (source: object, success: boolean) => {
            if (source !== transport) return;
            setAttempt(n => n + 1);
            if (success) onInstalled();
        };
        installListeners.add(listener);
        return () => {
            installListeners.delete(listener);
        };
    }, [transport, onInstalled]);

    useEffect(() => {
        if (installing) return;
        let current = true;
        const refresh = () =>
            transport.getBriefbackStatus().then(
                status =>
                    current &&
                    setState(previous =>
                        previous.kind === 'ready' &&
                        previous.status.fingerprint === status.fingerprint &&
                        JSON.stringify(previous.status.backups) === JSON.stringify(status.backups)
                            ? previous
                            : {
                                  kind: 'ready',
                                  status,
                                  error:
                                      previous.kind === 'ready'
                                          ? previous.status.backups?.length && !status.backups?.length
                                              ? undefined
                                              : previous.error
                                          : previous.kind === 'failed' && previous.installationError
                                            ? previous.message
                                            : undefined,
                              }
                    ),
                error =>
                    current &&
                    setState(previous =>
                        previous.kind === 'ready' || (previous.kind === 'failed' && previous.installationError)
                            ? previous
                            : {
                                  kind: 'failed',
                                  message:
                                      error instanceof TransportError && error.status === 404
                                          ? m.desktop_briefback_restart()
                                          : m.desktop_couldn_t_check_briefback_installation_try_again(),
                              }
                    )
            );
        void refresh();
        // Missing skill roots have no watcher until they are created.
        const timer = setInterval(() => void refresh(), 10000);
        return () => {
            current = false;
            clearInterval(timer);
        };
    }, [transport, attempt, revision, installing]);

    useEffect(() => {
        if (!fingerprint) return;
        let current = true;
        setUpdateResult({ fingerprint, value: 'checking' });
        transport.checkBriefbackUpdate(fingerprint).then(
            value => current && setUpdateResult({ fingerprint, value }),
            () => current && setUpdateResult({ fingerprint, value: 'unknown' })
        );
        return () => {
            current = false;
        };
    }, [transport, fingerprint, updateAttempt]);

    const install = useCallback(() => {
        if (state.kind !== 'ready' || installing || !state.status.backups || state.status.backups.length) return;
        const { status } = state;
        const reinstall = installed && update === 'up-to-date';
        openConfirmModal({
            title: reinstall
                ? m.desktop_reinstall_briefback()
                : installed
                  ? m.desktop_update_briefback()
                  : m.desktop_install_briefback(),
            message: m.desktop_briefback_goes_in_agents_skills_and_claude_skills_replacing_any_copy_already_there(),
            confirmLabel: reinstall
                ? m.desktop_settings_reinstall()
                : installed
                  ? m.desktop_update()
                  : m.desktop_provider_install(),
            confirmColor: 'contrast',
            initialFocus: 'cancel',
            onConfirm: () => {
                if (activeInstalls.has(transport)) {
                    toast.info({ message: m.desktop_briefback_installation_is_already_running() });
                    return;
                }
                activeInstalls.add(transport);
                setInstalling(true);
                const progress = toast.progress({
                    title: m.desktop_installing_briefback(),
                    total: 1,
                    initialValue: null,
                    format: () => m.desktop_conversation_working(),
                });
                let success = false;
                void (async () => {
                    try {
                        const next = await transport.installBriefback(status.fingerprint);
                        setUpdateResult(undefined);
                        setUpdateAttempt(n => n + 1);
                        setState({ kind: 'ready', status: next });
                        success = true;
                        toast.success({ message: m.desktop_briefback_is_ready() });
                    } catch (error) {
                        const message =
                            error instanceof TransportError && (error.status === 503 || error.status === 409)
                                ? displayError(error)
                                : m.desktop_settings_briefback_install_failed();
                        toast.error({ message, timeout: 0 });
                        // The filesystem may have changed since confirmation; inspect it before allowing another attempt.
                        try {
                            const next = await transport.getBriefbackStatus();
                            setState({ kind: 'ready', status: next, error: message });
                        } catch {
                            setState({ kind: 'failed', message, installationError: true });
                        }
                    } finally {
                        setInstalling(false);
                        activeInstalls.delete(transport);
                        progress.close();
                        for (const listener of installListeners) listener(transport, success);
                    }
                })();
            },
        });
    }, [state, installing, installed, update, transport, onInstalled]);

    const partial = state.kind === 'ready' && state.status.copies.some(copy => copy.exists);
    const label =
        state.kind === 'loading'
            ? `${m.desktop_settings_checking()}…`
            : state.kind === 'failed'
              ? m.desktop_conversation_unavailable()
              : needsRecovery
                ? m.desktop_settings_skills_recovery_needed()
                : unsupported
                  ? m.desktop_conversation_unavailable()
                  : installed
                    ? m.desktop_settings_dictation_installed()
                    : partial
                      ? m.desktop_settings_skills_partially_installed()
                      : m.desktop_connections_not_installed();
    const retry = state.kind === 'failed' || needsRecovery || unsupported;
    const showUpdate = installed && !needsRecovery && !unsupported;
    const showAction = !retry && (installing || !installed || update !== 'checking');
    const actionLabel = !installed
        ? installing
            ? `${m.desktop_installing()}…`
            : m.desktop_provider_install()
        : installing
          ? `${m.desktop_updating()}…`
          : update === 'up-to-date'
            ? m.desktop_settings_reinstall()
            : m.desktop_update();

    return (
        <SettingsLayout.Section title={m.desktop_settings_copy_recommended_skills()}>
            <SettingsLayout.Card>
                <SettingsLayout.Block className={styles.row}>
                    <div className={styles.body}>
                        <div className={styles.heading}>
                            <Text variant="sm" weight="medium">
                                Briefback
                            </Text>
                            <Chip size="xs" data-testid="briefback-status">
                                {label}
                            </Chip>
                        </div>
                        <Text variant="sm" color="secondary">
                            {m.desktop_briefback_desc()}
                        </Text>
                        {needsRecovery ? (
                            <div className={styles.recovery} role="alert">
                                <Text color="danger" variant="sm">
                                    {m.desktop_briefback_restore_steps()}
                                </Text>
                                {backups?.map(path => (
                                    <Text key={path} variant="sm">
                                        {path}
                                    </Text>
                                ))}
                            </div>
                        ) : unsupported ? (
                            <Text color="danger" variant="sm" role="alert">
                                {m.desktop_briefback_restart()}
                            </Text>
                        ) : !installing && (state.kind === 'failed' || (state.kind === 'ready' && state.error)) ? (
                            <Text color="danger" variant="sm" role="alert">
                                {state.kind === 'failed' ? state.message : state.error}
                            </Text>
                        ) : null}
                    </div>
                    <div className={styles.side}>
                        {showUpdate && (
                            <Text variant="sm" color="secondary" data-testid="briefback-update-status">
                                {update === 'checking'
                                    ? m.desktop_settings_skills_checking_updates()
                                    : update === 'unknown'
                                      ? m.desktop_settings_skills_version_unknown()
                                      : update === 'update-available'
                                        ? m.desktop_settings_provider_update_available()
                                        : m.desktop_settings_skills_up_to_date()}
                            </Text>
                        )}
                        {retry ? (
                            <Button
                                size="sm"
                                variant="bordered"
                                onPress={() => {
                                    setAttempt(n => n + 1);
                                }}
                            >
                                {m.desktop_try_again()}
                            </Button>
                        ) : showAction ? (
                            <Button
                                size="sm"
                                variant="bordered"
                                isDisabled={state.kind !== 'ready' || installing}
                                onPress={install}
                                data-testid="briefback-install"
                            >
                                {actionLabel}
                            </Button>
                        ) : null}
                    </div>
                </SettingsLayout.Block>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}
