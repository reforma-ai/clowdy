import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { aiMemberSchema } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import { backends } from '../../backends/backendsStore';

import type { AiMember, BackendResolvedSettings, Project } from '@clowdy/protocol';
import type { BackendConnection } from '../../../../shared/backends';

type SaveMember = (member: AiMember) => Promise<void>;

export const SpaceAiMembers = observer(function SpaceAiMembers({ project }: { project: Project }) {
    const root = useRootStore();
    const link = backends.linkOf(project.id);
    if (link) {
        const connection = backends.connectionOfBackend(link.backendId);
        return <SharedAiMembers connection={connection} spaceId={link.spaceId} />;
    }
    return (
        <MembersSection
            members={project.settings.aiMembers ?? []}
            save={async member => {
                if (backends.linkOf(project.id)) throw new Error(m.desktop_project_ai_members_backend_changed());
                const result = await root.command({ type: 'project.update', projectId: project.id, aiMember: member });
                if (!result.ok) throw new Error(displayError(result.error));
            }}
        />
    );
});

export const SharedAiMembers = observer(function SharedAiMembers({
    connection,
    spaceId,
}: {
    connection?: BackendConnection;
    spaceId: string;
}) {
    const current =
        connection &&
        backends.connected.find(
            candidate =>
                candidate.id === connection.id &&
                candidate.backendId === connection.backendId &&
                candidate.user?.id === connection.user?.id
        );
    if (!current)
        return (
            <SettingsLayout.Section title={m.desktop_settings_copy_ai_members()}>
                <Text color="secondary">{m.desktop_ai_members_unavailable()}</Text>
            </SettingsLayout.Section>
        );
    return (
        <RemoteMembers
            key={JSON.stringify([current.id, current.backendId, current.user?.id, spaceId])}
            connection={current}
            spaceId={spaceId}
        />
    );
});

function RemoteMembers({ connection, spaceId }: { connection: BackendConnection; spaceId: string }) {
    const [members, setMembers] = useState<AiMember[]>();
    const [canManage, setCanManage] = useState(false);
    const authority = useRef(false);
    const [failure, setFailure] = useState(false);
    const mounted = useRef(false);
    const reads = useRef(0);
    const writing = useRef(false);
    const path = `/v1/spaces/${encodeURIComponent(spaceId)}/ai-members`;
    const current = () =>
        backends.connected.some(
            candidate =>
                candidate.id === connection.id &&
                candidate.backendId === connection.backendId &&
                candidate.user?.id === connection.user?.id
        );
    useEffect(() => {
        mounted.current = true;
        const refresh = async () => {
            if (writing.current) return;
            const read = ++reads.current;
            try {
                const [value, policy] = await Promise.all([
                    backends.request<AiMember[]>(connection.id, 'GET', path),
                    backends.request<BackendResolvedSettings>(
                        connection.id,
                        'GET',
                        `/v1/spaces/${encodeURIComponent(spaceId)}/settings/resolved`
                    ),
                ]);
                if (!mounted.current || read !== reads.current || !current()) return;
                authority.current = policy.canEditPolicy === true;
                setCanManage(authority.current);
                setMembers(value);
                setFailure(false);
            } catch {
                if (!mounted.current || read !== reads.current) return;
                authority.current = false;
                setCanManage(false);
                setMembers(undefined);
                setFailure(true);
            }
        };
        void refresh();
        const timer = setInterval(refresh, 10_000);
        return () => {
            mounted.current = false;
            authority.current = false;
            ++reads.current;
            clearInterval(timer);
        };
    }, [connection.id, connection.backendId, connection.user?.id, path]);
    if (!members)
        return (
            <SettingsLayout.Section title={m.desktop_settings_copy_ai_members()}>
                <Text color="secondary">
                    {failure ? m.desktop_ai_members_unavailable() : m.desktop_settings_copy_loading()}
                </Text>
            </SettingsLayout.Section>
        );
    return (
        <MembersSection
            members={members}
            canManage={canManage}
            save={async member => {
                if (!mounted.current || !current()) throw new Error(m.desktop_project_ai_members_backend_changed());
                if (!authority.current) throw new Error(m.desktop_project_ai_members_admin_required());
                if (writing.current) throw new Error(m.desktop_project_ai_members_saving());
                writing.current = true;
                ++reads.current;
                try {
                    const policy = await backends.request<BackendResolvedSettings>(
                        connection.id,
                        'GET',
                        `/v1/spaces/${encodeURIComponent(spaceId)}/settings/resolved`
                    );
                    authority.current = policy.canEditPolicy === true;
                    if (mounted.current) setCanManage(authority.current);
                    if (!mounted.current || !current() || !authority.current)
                        throw new Error(m.desktop_project_ai_members_unavailable());
                    const saved = await backends.request<AiMember>(connection.id, 'POST', path, member);
                    if (mounted.current && current())
                        setMembers(previous => [...(previous ?? []).filter(item => item.id !== saved.id), saved]);
                } catch (error) {
                    authority.current = false;
                    if (mounted.current) {
                        setCanManage(false);
                        setMembers(undefined);
                        setFailure(true);
                    }
                    throw error;
                } finally {
                    writing.current = false;
                }
            }}
        />
    );
}

function MembersSection({
    members,
    save,
    canManage = true,
}: {
    members: readonly AiMember[];
    save: SaveMember;
    canManage?: boolean;
}) {
    const dialog = useRef<ReturnType<typeof openFormDialog> | undefined>(undefined);
    const profiles = JSON.stringify(members);
    useEffect(() => {
        // A changed profile or authority invalidates any draft opened under the previous state.
        return () => {
            dialog.current?.cancel();
            dialog.current = undefined;
        };
    }, [canManage, profiles]);
    const edit = (member?: AiMember) => {
        if (!canManage) return;
        dialog.current = openFormDialog({ width: 480, component: <MemberForm member={member} save={save} /> });
    };
    const addMember = (
        <Button size="sm" isDisabled={!canManage} onPress={() => edit()}>
            <Plus aria-hidden="true" /> {m.desktop_member_add()}
        </Button>
    );

    return (
        <SettingsLayout.Section title={m.desktop_settings_copy_ai_members()}>
            {members.length === 0 ? (
                <SettingsLayout.EmptyCard label={m.desktop_settings_extra_no_ai_members_yet()} action={addMember} />
            ) : (
                <>
                    <SettingsLayout.Card as="ul">
                        {[...members]
                            .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
                            .map(member => (
                                <SettingsLayout.Row
                                    key={member.id}
                                    as="li"
                                    title={member.name}
                                    description={member.archived ? `${member.role} (archived)` : member.role}
                                >
                                    <SettingsLayout.RowActions>
                                        <Button
                                            isDisabled={!canManage}
                                            variant="ghost"
                                            size="sm"
                                            onPress={() => edit(member)}
                                            aria-label={m.desktop_edit_name({ name: member.name })}
                                        >
                                            {m.desktop_settings_copy_edit()}
                                        </Button>
                                    </SettingsLayout.RowActions>
                                </SettingsLayout.Row>
                            ))}
                    </SettingsLayout.Card>
                    <SettingsLayout.ListActions>{addMember}</SettingsLayout.ListActions>
                </>
            )}
        </SettingsLayout.Section>
    );
}

function MemberForm({ member, save }: { member?: AiMember; save: SaveMember }) {
    const { modal } = useModalContext();
    const [draft, setDraft] = useState<AiMember>(
        () => member ?? { id: `ai_${crypto.randomUUID()}`, name: '', role: '', instructions: '' }
    );
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const change = (patch: Partial<AiMember>) => setDraft(previous => ({ ...previous, ...patch }));
    const valid = aiMemberSchema.safeParse(draft);
    const submit = async (profile: AiMember) => {
        if (pending) return;
        const result = aiMemberSchema.safeParse(profile);
        if (!result.success) return;
        setPending(true);
        setError('');
        try {
            await save(result.data);
            modal.cancel();
        } catch (error) {
            setError(error instanceof Error ? displayError(error) : m.desktop_project_ai_member_save_failed());
            setPending(false);
        }
    };
    return (
        <DialogLayout
            title={member ? m.desktop_edit_ai_member() : m.desktop_add_ai_member()}
            onSubmit={() => void submit(draft)}
            actions={
                <>
                    {member && (
                        <Button
                            variant="ghost"
                            isDisabled={pending}
                            onPress={() => void submit({ ...member, archived: !member.archived })}
                        >
                            {member.archived ? m.desktop_restore() : m.desktop_conversation_archive()}
                        </Button>
                    )}
                    <Button type="submit" color="contrast" isDisabled={!valid.success} isPending={pending}>
                        {member ? m.common_save() : m.desktop_member_add()}
                    </Button>
                </>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_name()}</FormField.Label>
                <Input
                    aria-label={m.desktop_settings_copy_name()}
                    type="text"
                    value={draft.name}
                    onChange={name => change({ name })}
                    placeholder="Maya"
                    maxLength={100}
                    autoFocus
                />
            </FormField>
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_role()}</FormField.Label>
                <Input
                    aria-label={m.desktop_settings_copy_role()}
                    type="text"
                    value={draft.role}
                    onChange={role => change({ role })}
                    placeholder={m.desktop_project_ai_member_role_example()}
                    maxLength={100}
                />
            </FormField>
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_instructions()}</FormField.Label>
                <Textarea
                    aria-label={m.desktop_settings_copy_instructions()}
                    value={draft.instructions}
                    onChange={instructions => change({ instructions })}
                    rows={5}
                    maxLength={16000}
                    placeholder={m.desktop_settings_extra_describe_how_this_member_should_approach_their_work()}
                />
            </FormField>
            {error && (
                <Text color="danger" role="alert">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
