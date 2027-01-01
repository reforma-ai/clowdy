import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { CopyButton } from '@clowdy/components/CopyButton';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import styles from './Organization.module.css';
import { useDialogRequest } from './useDialogRequest';

import type { BackendInvitationIssueResult, BackendMembership, BackendSpace } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';

type Scope = Pick<BackendMembership, 'role' | 'spaceAccess' | 'spaceIds'>;

const DIALOG_WIDTH = 440;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface MemberDialogProps {
    webAuth: WebAuthBridge;
    teamId: string;
    /** The Spaces of the organization, to choose from. */
    spaces: readonly BackendSpace[];
    onSaved: () => void;
}

/** Emails the invitation when available, or shows the link once for manual sharing. */
export function openInviteDialog(props: MemberDialogProps): void {
    openFormDialog({ width: DIALOG_WIDTH, component: <InviteDialog {...props} /> });
}

/** Changes what a member may do and see, or removes them. */
export function openManageMemberDialog(props: MemberDialogProps & { member: BackendMembership; name: string }): void {
    openFormDialog({ width: DIALOG_WIDTH, component: <ManageMemberDialog {...props} /> });
}

const membershipOf = ({ role, spaceAccess, spaceIds }: Scope) => ({
    role,
    spaceAccess,
    spaceIds: spaceAccess === 'all' ? [] : (spaceIds ?? []),
});

function InviteDialog({ webAuth, teamId, spaces, onSaved }: MemberDialogProps) {
    const { modal } = useModalContext();
    const [email, setEmail] = useState('');
    const [scope, setScope] = useState<Scope>({ role: 'member', spaceAccess: 'all' });
    const [link, setLink] = useState('');
    const [emailStatus, setEmailStatus] = useState<BackendInvitationIssueResult['delivery']>();
    const { pending, error, run } = useDialogRequest(webAuth);

    const submit = () =>
        run(async () => {
            const address = email.trim();
            if (address && !EMAIL.test(address)) throw new Error(m.web_enter_a_valid_email_address());
            const { token, delivery } = await webAuth.request<BackendInvitationIssueResult>('invitations', {
                teamId,
                ...membershipOf(scope),
                ...(address && { email: address }),
            });
            onSaved();
            if (delivery === 'sent') {
                toast.success({ message: m.web_invitation_emailed({ email: address }) });
                modal.cancel();
                return;
            }
            setEmailStatus(delivery);
            setLink(`${webAuth.webUrl ?? window.location.origin}/#invite=${encodeURIComponent(token)}`);
        });

    // The link is shown only here, so a stray click or Escape must not close it: Done does.
    useEffect(() => {
        if (link && !pending) modal.setDismissable(false);
    }, [link, pending, modal]);

    if (link) {
        return (
            <DialogLayout
                title={m.web_invitation_link()}
                description={
                    emailStatus === 'failed'
                        ? m.web_invitation_email_failed()
                        : emailStatus === 'pending'
                          ? m.web_invitation_email_pending()
                          : m.web_copy_it_now_the_link_is_not_shown_again_it_works_once_for_24_hours()
                }
                actions={
                    <>
                        <Button onPress={() => modal.cancel()}>{m.web_done()}</Button>
                        <CopyButton value={link} variant="filled" color="contrast" autoFocus>
                            {m.web_copy_link()}
                        </CopyButton>
                    </>
                }
            >
                <Text variant="code" className={styles.link}>
                    {link}
                </Text>
            </DialogLayout>
        );
    }

    return (
        <DialogLayout
            title={m.web_invite_a_person()}
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="contrast" isPending={pending}>
                    {email.trim() ? m.web_send_invitation() : m.web_create_invitation_link()}
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.web_email()}</FormField.Label>
                <FormField.Description>{m.web_invite_email_hint()}</FormField.Description>
                <Input
                    type="email"
                    aria-label={m.web_email()}
                    placeholder="name@example.com"
                    value={email}
                    onChange={setEmail}
                    maxLength={254}
                    isDisabled={pending}
                    autoFocus
                />
            </FormField>
            <ScopeFields value={scope} onChange={setScope} spaces={spaces} isDisabled={pending} />
            <Failure text={error} />
        </DialogLayout>
    );
}

function ManageMemberDialog({
    webAuth,
    teamId,
    spaces,
    onSaved,
    member,
    name,
}: MemberDialogProps & { member: BackendMembership; name: string }) {
    const { modal } = useModalContext();
    const [scope, setScope] = useState<Scope>(member);
    const { pending, error, run } = useDialogRequest(webAuth);

    const save = (membership: ReturnType<typeof membershipOf> | null) =>
        run(async () => {
            await webAuth.request('members', { teamId, userId: member.userId, membership });
            onSaved();
            modal.cancel();
        });

    return (
        <DialogLayout
            className={styles.memberDialog}
            title={m.web_manage_person({ name })}
            onSubmit={() => void save(membershipOf(scope))}
            actions={
                <>
                    <Button
                        variant="filling"
                        color="danger"
                        className={styles.remove}
                        isDisabled={pending}
                        onPress={() =>
                            openConfirmModal({
                                title: m.desktop_remove_name({ name }),
                                message: m.web_remove_member_message(),
                                confirmLabel: m.common_remove(),
                                destructive: true,
                                initialFocus: 'cancel',
                                onConfirm: () => save(null),
                            })
                        }
                    >
                        {m.web_remove_member()}
                    </Button>
                    <Button type="submit" color="contrast" isPending={pending}>
                        {m.web_save_access()}
                    </Button>
                </>
            }
        >
            <ScopeFields value={scope} onChange={setScope} spaces={spaces} isDisabled={pending} />
            <Failure text={error} />
        </DialogLayout>
    );
}

function Failure({ text }: { text: string }) {
    return (
        text && (
            <Text variant="sm" color="danger" role="alert">
                {text}
            </Text>
        )
    );
}

function ScopeFields({
    value,
    onChange,
    spaces,
    isDisabled,
}: {
    value: Scope;
    onChange: (value: Scope) => void;
    spaces: readonly BackendSpace[];
    isDisabled: boolean;
}) {
    const isAdmin = value.role === 'admin';
    const chosen = value.spaceIds ?? [];

    return (
        <>
            <FormField layout="vertical">
                <FormField.Label>{m.web_role()}</FormField.Label>
                <FormField.Description>
                    {isAdmin
                        ? m.web_manages_people_and_policy_with_access_to_every_space()
                        : m.web_works_in_the_spaces_you_choose()}
                </FormField.Description>
                <Select
                    aria-label={m.web_role()}
                    selectedKey={value.role}
                    isDisabled={isDisabled}
                    onSelectionChange={(key: unknown) =>
                        onChange(key === 'admin' ? { role: 'admin', spaceAccess: 'all' } : { ...value, role: 'member' })
                    }
                    items={[
                        { id: 'member', name: m.web_member() },
                        { id: 'admin', name: m.web_administrator() },
                    ]}
                >
                    {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                </Select>
            </FormField>
            {!isAdmin && (
                <FormField layout="vertical">
                    <FormField.Label>{m.web_space_access()}</FormField.Label>
                    <FormField.Description>
                        {value.spaceAccess === 'all'
                            ? m.web_includes_spaces_created_later()
                            : m.web_only_the_spaces_checked_below()}
                    </FormField.Description>
                    <Select
                        aria-label={m.web_space_access()}
                        selectedKey={value.spaceAccess}
                        isDisabled={isDisabled}
                        onSelectionChange={(key: unknown) =>
                            onChange({ ...value, spaceAccess: key === 'selected' ? 'selected' : 'all', spaceIds: [] })
                        }
                        items={[
                            { id: 'all', name: m.web_all_spaces() },
                            { id: 'selected', name: m.web_selected_spaces() },
                        ]}
                    >
                        {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                    </Select>
                </FormField>
            )}
            {!isAdmin && value.spaceAccess === 'selected' && (
                <div className={styles.choices} role="group" aria-label={m.web_selected_spaces()}>
                    {spaces.map(space => (
                        <Checkbox
                            key={space.id}
                            isDisabled={isDisabled}
                            isSelected={chosen.includes(space.id)}
                            onChange={checked =>
                                onChange({
                                    ...value,
                                    spaceIds: checked ? [...chosen, space.id] : chosen.filter(id => id !== space.id),
                                })
                            }
                        >
                            {space.name}
                        </Checkbox>
                    ))}
                    {!spaces.length && <Text color="secondary">{m.web_this_organization_has_no_spaces_yet()}</Text>}
                </div>
            )}
        </>
    );
}
