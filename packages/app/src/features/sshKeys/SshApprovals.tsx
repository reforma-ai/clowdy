import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout, Z_INDEX } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useState } from 'react';

import { useNow } from '../../shared/useNow';
import styles from './SshApprovals.module.css';
import { sshKeySharing } from './sshKeySharing';
import { isPhoneSshKey, sshKeySourceName } from './sshKeyText';

import type { SshApprovalRequest, SshRemember } from '../../bridge/sshKeys';

/** The dialog comes by itself, maybe under a click or a key that was meant for something else, so Allow waits a moment. */
const ARM_MS = 600;
/** The time left is shown near its end, when the dialog is about to go. */
const LAST_SECONDS = 20;

function titleOf({ kind, namespace, host, user = '' }: SshApprovalRequest): string {
    if (kind === 'signature')
        return namespace === 'git' ? m.desktop_ssh_ask_git() : m.desktop_ssh_ask_sign({ namespace: namespace ?? '' });
    return host ? m.desktop_ssh_ask_log_in({ host, user }) : m.desktop_ssh_ask_log_in_somewhere({ user });
}

function warningOf({ kind, known, verified, key }: SshApprovalRequest): string | undefined {
    if (kind === 'signature' || known) return undefined;
    if (!verified) return m.desktop_ssh_ask_unverified_server();
    return isPhoneSshKey(key.source) ? m.desktop_ssh_ask_phone_unknown_server() : m.desktop_ssh_ask_unknown_server();
}

function rememberLabel(remember: SshRemember, { kind, origin }: SshApprovalRequest): string {
    if (remember === 'once') return m.desktop_ssh_ask_once();
    if (remember === 'chat')
        return origin.kind === 'terminal' ? m.desktop_ssh_ask_for_terminal() : m.desktop_ssh_ask_for_chat();
    return kind === 'login' ? m.desktop_ssh_ask_always_server() : m.desktop_ssh_ask_always();
}

function originLabel({ kind, title }: SshApprovalRequest['origin']): string {
    if (!title) return m.desktop_ssh_ask_from();
    return kind === 'terminal' ? m.desktop_ssh_ask_terminal() : m.desktop_ssh_ask_chat();
}

function originName({ kind }: SshApprovalRequest['origin']): string {
    if (kind === 'git') return m.desktop_ssh_ask_clowdy_git();
    return kind === 'terminal' ? m.desktop_ssh_ask_terminal() : m.desktop_ssh_ask_chat();
}

function Detail({ label, code, children }: { label: string; code?: boolean; children: ReactNode }) {
    return (
        <>
            <Text as="dt" variant="sm" color="secondary">
                {label}
            </Text>
            <Text as="dd" variant={code ? 'code' : 'sm'} wrap="anywhere" select="text" className={styles.value}>
                {children}
            </Text>
        </>
    );
}

function SshApproval({ request, waiting }: { request: SshApprovalRequest; waiting: number }) {
    const [remember, setRemember] = useState<SshRemember>('once');
    const [isArmed, setArmed] = useState(false);
    const [answering, setAnswering] = useState<'allow' | 'deny'>();
    const secondsLeft = Math.max(0, Math.ceil((request.expiresAt - useNow(1000)) / 1000));
    const warning = warningOf(request);
    const { origin, command, key, hostFingerprint, deviceName } = request;
    const description = isPhoneSshKey(key.source)
        ? m.desktop_ssh_ask_phone_description({ device: deviceName })
        : m.desktop_ssh_ask_description({ device: deviceName });

    useEffect(() => {
        const timer = setTimeout(() => setArmed(true), ARM_MS);
        return () => clearTimeout(timer);
    }, []);

    const answer = async (allow: boolean) => {
        setAnswering(allow ? 'allow' : 'deny');
        try {
            await sshKeySharing.answer(request.id, { allow, remember });
        } catch {
            setAnswering(undefined);
            toast.error({ message: m.desktop_ssh_ask_failed() });
        }
    };

    return (
        <DialogLayout title={titleOf(request)} description={description}>
            <dl className={styles.details}>
                <Detail label={originLabel(origin)}>{origin.title ?? originName(origin)}</Detail>
                {command && (
                    <Detail label={m.desktop_ssh_ask_command()} code>
                        {command}
                    </Detail>
                )}
                <Detail label={m.desktop_ssh_ask_key()}>{`${key.name}, ${sshKeySourceName(key.source)}`}</Detail>
                {warning && hostFingerprint && (
                    <Detail label={m.desktop_ssh_ask_fingerprint()} code>
                        {hostFingerprint}
                    </Detail>
                )}
            </dl>
            {warning && (
                <Alert color="warning" role="note">
                    <AlertIcon>
                        <AttentionCircle />
                    </AlertIcon>
                    <AlertDescription>{warning}</AlertDescription>
                </Alert>
            )}
            <div className={styles.footer}>
                {request.remember.length > 1 && (
                    <Select
                        aria-label={m.desktop_ssh_ask_remember()}
                        className={styles.remember}
                        items={request.remember.map(id => ({ id, label: rememberLabel(id, request) }))}
                        selectedKey={remember}
                        onSelectionChange={(chosen: unknown) => {
                            const choice = request.remember.find(id => id === chosen);
                            if (choice) setRemember(choice);
                        }}
                    >
                        {option => <ListBoxItem id={option.id} text={option.label} />}
                    </Select>
                )}
                <div className={styles.answers}>
                    <Button
                        variant="filled"
                        color="secondary"
                        isPending={answering === 'deny'}
                        isDisabled={answering === 'allow'}
                        onPress={() => void answer(false)}
                    >
                        {m.desktop_ssh_ask_deny()}
                    </Button>
                    <Button
                        variant="filled"
                        color="contrast"
                        isPending={answering === 'allow'}
                        isDisabled={!isArmed || answering === 'deny'}
                        onPress={() => void answer(true)}
                    >
                        {m.desktop_ssh_ask_allow()}
                    </Button>
                </div>
            </div>
            {(secondsLeft <= LAST_SECONDS || waiting > 0) && (
                <Text variant="xs" color="secondary" role="status">
                    {secondsLeft <= LAST_SECONDS
                        ? m.desktop_ssh_ask_expires({ seconds: secondsLeft })
                        : m.desktop_ssh_ask_waiting({ count: waiting })}
                </Text>
            )}
        </DialogLayout>
    );
}

/** The questions of devices that want to use an SSH key of this Mac or phone, one at a time and over whatever the window shows. */
export const SshApprovals = observer(function SshApprovals() {
    const [request, ...waiting] = sshKeySharing.requests;
    if (!request) return null;
    return (
        <Dialog
            key={request.id}
            isOpen
            width={460}
            role="alertdialog"
            zIndex={Z_INDEX.confirm}
            shadow
            clickOut={false}
            closeButton={false}
            handle={false}
            closeOnEscape
            onOpenChange={open => {
                if (!open && sshKeySharing.requests.some(pending => pending.id === request.id))
                    void sshKeySharing.answer(request.id, { allow: false, remember: 'once' }).catch(() => undefined);
            }}
        >
            <SshApproval request={request} waiting={waiting.length} />
        </Dialog>
    );
});
