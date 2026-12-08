import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { Plus } from '@clowdy/icons/14';
import { aiMemberSchema } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import { backends } from '../../backends/backendsStore';

import type { AiMember, Project } from '@clowdy/protocol';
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
                if (backends.linkOf(project.id)) throw new Error('The Space backend changed');
                const result = await root.command({ type: 'project.update', projectId: project.id, aiMember: member });
                if (!result.ok) throw new Error(result.error.message);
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
            <SettingsLayout.Section title="AI members">
                <Text color="secondary">AI members unavailable</Text>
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
                const value = await backends.request<AiMember[]>(connection.id, 'GET', path);
                if (!mounted.current || read !== reads.current || !current()) return;
                setMembers(value);
                setFailure(false);
            } catch {
                if (!mounted.current || read !== reads.current) return;
                setMembers(undefined);
                setFailure(true);
            }
        };
        void refresh();
        const timer = setInterval(refresh, 10_000);
        return () => {
            mounted.current = false;
            ++reads.current;
            clearInterval(timer);
        };
    }, [connection.id, connection.backendId, connection.user?.id, path]);
    if (!members)
        return (
            <SettingsLayout.Section title="AI members">
                <Text color="secondary">{failure ? 'AI members unavailable' : 'Loading…'}</Text>
            </SettingsLayout.Section>
        );
    return (
        <MembersSection
            members={members}
            save={async member => {
                if (!mounted.current || !current()) throw new Error('The Space backend changed');
                if (writing.current) throw new Error('AI members are being updated');
                writing.current = true;
                ++reads.current;
                try {
                    const saved = await backends.request<AiMember>(connection.id, 'POST', path, member);
                    if (mounted.current && current())
                        setMembers(previous => [...(previous ?? []).filter(item => item.id !== saved.id), saved]);
                } finally {
                    writing.current = false;
                }
            }}
        />
    );
}

function MembersSection({ members, save }: { members: readonly AiMember[]; save: SaveMember }) {
    const edit = (member?: AiMember) =>
        openFormDialog({ width: 480, component: <MemberForm member={member} save={save} /> });
    return (
        <SettingsLayout.Section title="AI members">
            <SettingsLayout.Card divided>
                {[...members]
                    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
                    .map(member => (
                        <SettingsLayout.Row
                            key={member.id}
                            title={member.name}
                            description={member.archived ? `${member.role} (archived)` : member.role}
                        >
                            <Button size="sm" onPress={() => edit(member)} aria-label={`Edit ${member.name}`}>
                                Edit
                            </Button>
                        </SettingsLayout.Row>
                    ))}
                <div>
                    <Button variant="filling" size="md" fullWidth onPress={() => edit()}>
                        <Plus aria-hidden="true" /> Add member
                    </Button>
                </div>
            </SettingsLayout.Card>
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
            setError(error instanceof Error ? error.message : 'Could not save AI member');
            setPending(false);
        }
    };
    return (
        <DialogLayout
            title={member ? 'Edit AI member' : 'Add AI member'}
            onSubmit={() => void submit(draft)}
            actions={
                <>
                    {member && (
                        <Button
                            variant="ghost"
                            isDisabled={pending}
                            onPress={() => void submit({ ...member, archived: !member.archived })}
                        >
                            {member.archived ? 'Restore' : 'Archive'}
                        </Button>
                    )}
                    <Button type="submit" color="primary" isDisabled={!valid.success} isPending={pending}>
                        {member ? 'Save' : 'Add member'}
                    </Button>
                </>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>Name</FormField.Label>
                <Input
                    aria-label="Name"
                    type="text"
                    value={draft.name}
                    onChange={name => change({ name })}
                    placeholder="Maya"
                    maxLength={100}
                    autoFocus
                />
            </FormField>
            <FormField layout="vertical">
                <FormField.Label>Role</FormField.Label>
                <Input
                    aria-label="Role"
                    type="text"
                    value={draft.role}
                    onChange={role => change({ role })}
                    placeholder="Marketing"
                    maxLength={100}
                />
            </FormField>
            <FormField layout="vertical">
                <FormField.Label>Instructions</FormField.Label>
                <Textarea
                    aria-label="Instructions"
                    value={draft.instructions}
                    onChange={instructions => change({ instructions })}
                    rows={5}
                    maxLength={16000}
                    placeholder="Describe how this member should approach their work"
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
