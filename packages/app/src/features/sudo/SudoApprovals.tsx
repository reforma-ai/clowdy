import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { PasswordInput } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { Dialog, useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, Z_INDEX } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { SUDO_INVALID_PASSWORD_REASON } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { TransportError } from '../../daemon/transport';
import { displayError } from '../../shared/i18nDaemon';
import { useNow } from '../../shared/useNow';
import { useRootStore } from '../../stores';
import styles from './SudoApprovals.module.css';

import type { SudoApprovalAnswer, SudoApprovalRequest, SudoRemember } from '@clowdy/protocol';
import type { PendingSudoApproval } from './SudoApprovalsStore';

/** The dialog comes by itself, maybe under a click or a key that was meant for something else, so Allow waits a moment. */
const ARM_MS = 600;
/** The time left is shown near its end, when the dialog is about to go. */
const LAST_SECONDS = 20;

const isInvalidPassword = (error: unknown): boolean =>
    error instanceof TransportError &&
    (error.details as { reason?: unknown } | undefined)?.reason === SUDO_INVALID_PASSWORD_REASON;

/** The device's own reason when it refused the answer, such as an account that may not use sudo or a question that is over. */
const failureMessage = (error: unknown): string =>
    error instanceof TransportError && (error.status === 403 || error.status === 409)
        ? displayError(error)
        : m.desktop_sudo_ask_failed();

const rememberLabel = (remember: SudoRemember): string =>
    remember === 'once' ? m.desktop_sudo_ask_once() : m.desktop_sudo_ask_session();

const originName = ({ kind }: SudoApprovalRequest['origin']): string =>
    kind === 'install' ? m.desktop_sudo_ask_installer() : m.desktop_sudo_ask_chat();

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

/** Escape does not close the dialog while an answer is on its way. */
function HoldOpen({ isHeld }: { isHeld: boolean }) {
    const { modal } = useModalContext();
    useEffect(() => modal.setDismissable(!isHeld), [modal, isHeld]);
    return null;
}

function SudoApproval({ pending, waiting }: { pending: PendingSudoApproval; waiting: number }) {
    const { sudoApprovals } = useRootStore();
    const { daemonId, deviceName, request } = pending;
    const { origin, command, cwd, user, targetUser } = request;
    const [password, setPassword] = useState('');
    const [passwordError, setPasswordError] = useState<string>();
    const [remember, setRemember] = useState<SudoRemember>('once');
    const [isArmed, setArmed] = useState(false);
    const [answering, setAnswering] = useState<'allow' | 'deny'>();
    /** Closed with Escape, which denies. It opens again when the device did not take that. */
    const [isDismissed, setDismissed] = useState(false);
    const isAnswering = useRef(false);
    const passwordRef = useRef<HTMLInputElement>(null);
    const secondsLeft = Math.max(0, Math.ceil((request.expiresAt - useNow(1000)) / 1000));
    const isRoot = targetUser === 'root';

    useEffect(() => {
        const timer = setTimeout(() => setArmed(true), ARM_MS);
        return () => clearTimeout(timer);
    }, []);

    const send = async (answer: SudoApprovalAnswer) => {
        if (isAnswering.current) return;
        isAnswering.current = true;
        setAnswering(answer.allow ? 'allow' : 'deny');
        setPasswordError(undefined);
        try {
            await sudoApprovals.answer(daemonId, request.id, answer);
        } catch (error) {
            isAnswering.current = false;
            setAnswering(undefined);
            setDismissed(false);
            setPassword('');
            if (isInvalidPassword(error)) setPasswordError(m.desktop_sudo_ask_password_incorrect());
            else toast.error({ message: failureMessage(error) });
            passwordRef.current?.focus();
        }
    };
    const deny = () => void send({ allow: false });
    const allow = () => {
        if (!isArmed) return;
        if (password) void send({ allow: true, password, remember });
        else setPasswordError(m.desktop_sudo_ask_password_required());
    };

    return (
        <Dialog
            isOpen={!isDismissed}
            width={460}
            role="alertdialog"
            zIndex={Z_INDEX.confirm}
            shadow
            clickOut={false}
            closeButton={false}
            handle={false}
            closeOnEscape
            onOpenChange={open => {
                if (open) return;
                setDismissed(true);
                deny();
            }}
        >
            <DialogLayout
                title={isRoot ? m.desktop_sudo_ask_title() : m.desktop_sudo_ask_title_user({ user: targetUser })}
                description={m.desktop_sudo_ask_description({ device: deviceName })}
            >
                <HoldOpen isHeld={answering !== undefined} />
                <dl className={styles.details}>
                    <Detail label={origin.title ? originName(origin) : m.desktop_sudo_ask_from()}>
                        {origin.title ?? originName(origin)}
                    </Detail>
                    <Detail label={m.desktop_sudo_ask_command()} code>
                        {command}
                    </Detail>
                    <Detail label={m.desktop_sudo_ask_folder()} code>
                        {cwd}
                    </Detail>
                    <Detail label={m.desktop_sudo_ask_account()}>{isRoot ? user : `${user} → ${targetUser}`}</Detail>
                </dl>
                <FormField layout="vertical" isInvalid={Boolean(passwordError)}>
                    <FormField.Label>{m.desktop_sudo_ask_password()}</FormField.Label>
                    <PasswordInput
                        aria-label={m.desktop_sudo_ask_password()}
                        inputRef={passwordRef}
                        value={password}
                        onChange={value => {
                            setPassword(value);
                            setPasswordError(undefined);
                        }}
                        onSubmit={allow}
                        autoFocus
                        autoComplete="off"
                        isReadOnly={answering !== undefined}
                    />
                    <FormField.Error>{passwordError}</FormField.Error>
                </FormField>
                <div className={styles.footer}>
                    {request.remember.length > 1 && (
                        <Select
                            aria-label={m.desktop_sudo_ask_remember()}
                            className={styles.remember}
                            items={request.remember.map(id => ({ id, label: rememberLabel(id) }))}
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
                            onPress={deny}
                        >
                            {m.desktop_sudo_ask_deny()}
                        </Button>
                        <Button
                            variant="filled"
                            color="contrast"
                            isPending={answering === 'allow'}
                            isDisabled={!isArmed || !password || answering === 'deny'}
                            onPress={allow}
                        >
                            {m.desktop_sudo_ask_allow()}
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
        </Dialog>
    );
}

/** The sudo questions of every connected device, one at a time and over whatever the window shows. */
export const SudoApprovals = observer(function SudoApprovals() {
    const [pending, ...waiting] = useRootStore().sudoApprovals.requests;
    if (!pending) return null;
    return (
        <SudoApproval key={`${pending.daemonId}:${pending.request.id}`} pending={pending} waiting={waiting.length} />
    );
});
