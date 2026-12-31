import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useRef, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';

import type { GitIdentity, GitIdentitySetup } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

interface CommitAuthorFormProps {
    transport: Transport;
    /** What the fields start with. */
    identity?: GitIdentity;
    onSaved?: (setup: GitIdentitySetup) => void;
}

/** Asks for the name and email of the commits made on the device behind `transport`, and saves them in its git configuration. */
export function openCommitAuthorForm(props: CommitAuthorFormProps): void {
    openFormDialog({ width: 440, component: <CommitAuthorForm {...props} /> });
}

function CommitAuthorForm({ transport, identity, onSaved }: CommitAuthorFormProps) {
    const { modal } = useModalContext();
    const [name, setName] = useState(identity?.name ?? '');
    const [email, setEmail] = useState(identity?.email ?? '');
    const [problem, setProblem] = useState<string>();
    const [isSaving, setSaving] = useState(false);
    const submitting = useRef(false);
    const isEmpty = name.trim() === '' || email.trim() === '';

    async function save() {
        if (submitting.current || isEmpty) return;
        submitting.current = true;
        setSaving(true);
        setProblem(undefined);
        modal.setDismissable(false);
        try {
            const setup = await transport.saveGitIdentity({ name: name.trim(), email: email.trim() });
            modal.setDismissable(true);
            modal.cancel();
            toast.success({ message: m.desktop_commit_author_saved() });
            onSaved?.(setup);
        } catch (error) {
            modal.setDismissable(true);
            setProblem(displayError(error));
            setSaving(false);
            submitting.current = false;
        }
    }

    const edit = (set: (value: string) => void) => (value: string) => {
        set(value);
        setProblem(undefined);
    };

    return (
        <DialogLayout
            title={m.desktop_commit_author()}
            description={m.desktop_commit_author_form_description()}
            onSubmit={() => void save()}
            actions={
                <Button type="submit" color="contrast" isDisabled={isEmpty} isPending={isSaving}>
                    {m.common_save()}
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_settings_copy_name()}</FormField.Label>
                <Input
                    type="text"
                    variant="bordered"
                    aria-label={m.desktop_settings_copy_name()}
                    maxLength={200}
                    isDisabled={isSaving}
                    value={name}
                    onChange={edit(setName)}
                    onSubmit={() => void save()}
                    autoFocus
                />
            </FormField>
            <FormField layout="vertical" isInvalid={Boolean(problem)}>
                <FormField.Label>{m.desktop_commit_author_email()}</FormField.Label>
                <Input
                    type="text"
                    inputMode="email"
                    variant="bordered"
                    aria-label={m.desktop_commit_author_email()}
                    maxLength={320}
                    isDisabled={isSaving}
                    value={email}
                    onChange={edit(setEmail)}
                    onSubmit={() => void save()}
                />
                <FormField.Error>{problem}</FormField.Error>
            </FormField>
        </DialogLayout>
    );
}
