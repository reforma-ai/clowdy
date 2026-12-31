import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { LinkButton } from '../../../shared/LinkButton';
import styles from './SignInWindow.module.css';

import type { AgentSignInSession } from '@clowdy/protocol';
import type { ReactNode } from 'react';

export interface SignInWindowProps {
    name: string;
    title: string;
    isOpen: boolean;
    session?: Pick<AgentSignInSession, 'url' | 'code' | 'pasteCode' | 'finishing' | 'message'> & {
        step: 'starting' | 'waiting' | 'failed' | 'done' | 'cancelled';
    };
    site?: string;
    browserMayOpen?: boolean;
    command?: string;
    starting?: boolean;
    error?: string;
    onCancel: () => void;
    onRetry: () => void;
    onSubmitCode?: (code: string) => Promise<unknown>;
    onDone?: () => void;
}

function Step({ title, children }: { title: string; children?: ReactNode }) {
    return (
        <li className={styles.step}>
            <div className={styles.stepBody}>
                <Text variant="sm" weight="medium">
                    {title}
                </Text>
                {children}
            </div>
        </li>
    );
}

/** Instructions stay visible while the program waits for the user's next action */
export function SignInWindow({
    name,
    title,
    isOpen,
    session,
    site,
    browserMayOpen = true,
    command,
    starting,
    error,
    onCancel,
    onRetry,
    onSubmitCode,
    onDone,
}: SignInWindowProps) {
    const [code, setCode] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [submitError, setSubmitError] = useState<string>();
    useEffect(() => {
        if (!isOpen) {
            setCode('');
            setSubmitError(undefined);
        }
    }, [isOpen]);
    const failure =
        error ||
        (!starting && session?.step === 'failed'
            ? session.message || m.desktop_settings_account_sign_in_failed()
            : undefined);
    const paste = session?.pasteCode;
    const submit = async () => {
        const value = code.trim();
        if (!value || submitting || !onSubmitCode) return;
        setCode('');
        setSubmitError(undefined);
        setSubmitting(true);
        try {
            await onSubmitCode(value);
        } catch (error) {
            setSubmitError(error instanceof Error ? error.message : String(error));
        } finally {
            setSubmitting(false);
        }
    };
    const waiting = (
        <Text as="span" variant="sm" color="secondary" className={styles.waiting} role="status">
            <Spinner size="xs" aria-hidden="true" />
            {session?.finishing ? m.desktop_settings_account_finishing() : m.desktop_sign_in_finishes_automatically()}
        </Text>
    );
    const browser =
        session?.url &&
        (session.url.startsWith('https://') ? (
            <LinkButton href={session.url}>
                {site ? m.desktop_open_name({ name: site }) : m.desktop_settings_account_open_page()}
            </LinkButton>
        ) : (
            <CopyButton value={session.url} variant="filled" size="sm">
                {m.desktop_settings_account_copy_link()}
            </CopyButton>
        ));
    return (
        <Dialog name={name} width={480} isOpen={isOpen} onCancel={onCancel} closeButton closeOnEscape clickOut>
            <DialogLayout title={title}>
                {failure ? (
                    <div className={styles.problem}>
                        <Text variant="sm" color="danger" role="alert">
                            {failure}
                        </Text>
                        <Button size="sm" variant="filled" onPress={onRetry}>
                            {m.desktop_try_again()}
                        </Button>
                    </div>
                ) : command ? (
                    <ol className={styles.steps}>
                        <Step title={m.desktop_sign_in_run_command()}>
                            <CopyButton value={command} variant="filled" size="sm">
                                <Text as="code" variant="code" wrap="anywhere">
                                    {command}
                                </Text>
                            </CopyButton>
                        </Step>
                        <Step title={m.desktop_sign_in_check_account()}>
                            <Button size="sm" variant="filled" color="contrast" isPending={starting} onPress={onDone}>
                                {m.desktop_conversation_done()}
                            </Button>
                        </Step>
                    </ol>
                ) : starting || !session || session.step === 'starting' ? (
                    <Text as="span" variant="sm" color="secondary" className={styles.waiting} role="status">
                        <Spinner size="xs" aria-hidden="true" />
                        {m.desktop_settings_account_starting()}
                    </Text>
                ) : (
                    <ol className={styles.steps}>
                        {session.code && (
                            <Step title={m.desktop_sign_in_copy_code()}>
                                <CopyButton value={session.code} variant="filled" size="sm">
                                    <Text as="code" variant="code">
                                        {session.code}
                                    </Text>
                                </CopyButton>
                            </Step>
                        )}
                        <Step title={m.desktop_sign_in_open_page()}>
                            {browser}
                            {browserMayOpen && (
                                <Text variant="sm" color="secondary">
                                    {m.desktop_sign_in_already_open()}
                                </Text>
                            )}
                        </Step>
                        {paste ? (
                            <>
                                <Step title={m.desktop_sign_in_paste_code()}>
                                    <Input
                                        size="sm"
                                        type="text"
                                        aria-label={m.desktop_sign_in_paste_code()}
                                        placeholder={m.desktop_settings_account_paste({ hint: paste.hint })}
                                        value={code}
                                        onChange={setCode}
                                        onSubmit={() => void submit()}
                                        isDisabled={submitting || session.finishing}
                                        autoComplete="off"
                                        autoCorrect="off"
                                        autoCapitalize="none"
                                        spellCheck={false}
                                    />
                                    {(paste.reply || submitError) && (
                                        <Text variant="sm" color="danger" role="alert">
                                            {submitError || paste.reply}
                                        </Text>
                                    )}
                                </Step>
                                <Step title={m.desktop_sign_in_send_code()}>
                                    <Button
                                        size="sm"
                                        color="contrast"
                                        variant="filled"
                                        isDisabled={!code.trim() || session.finishing}
                                        isPending={submitting}
                                        onPress={() => void submit()}
                                    >
                                        {m.desktop_conversation_done()}
                                    </Button>
                                    {session.finishing ? waiting : paste.sent && !paste.reply ? waiting : null}
                                </Step>
                            </>
                        ) : (
                            <Step title={m.desktop_sign_in_come_back()}>{waiting}</Step>
                        )}
                    </ol>
                )}
            </DialogLayout>
        </Dialog>
    );
}
