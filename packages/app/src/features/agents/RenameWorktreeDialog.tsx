import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';

interface RenameWorktreeProps {
    name: string;
    placeholder: string;
    onSave: (name: string) => void | Promise<void>;
}

export function openRenameWorktree(props: RenameWorktreeProps): void {
    openFormDialog({ width: 420, component: <RenameWorktreeForm {...props} /> });
}

function RenameWorktreeForm({ name, placeholder, onSave }: RenameWorktreeProps) {
    const { modal } = useModalContext();
    const [draft, setDraft] = useState(name);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState<string>();
    const changed = draft.trim() !== name;

    return (
        <DialogLayout
            title={m.desktop_worktree_rename()}
            onSubmit={async () => {
                if (!changed || pending) return;
                modal.setDismissable(false);
                setPending(true);
                setError(undefined);
                try {
                    await onSave(draft.trim());
                } catch (error) {
                    setError(displayError(error));
                    return;
                } finally {
                    setPending(false);
                    modal.setDismissable(true);
                }
                modal.cancel();
            }}
            actions={
                <Button type="submit" color="contrast" fullWidth isDisabled={!changed} isPending={pending}>
                    {m.common_save()}
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_workspace_worktree_name()}</FormField.Label>
                <FormField.Description>{m.desktop_worktree_sidebar_name_hint()}</FormField.Description>
                <Input
                    type="text"
                    aria-label={m.desktop_workspace_worktree_name()}
                    value={draft}
                    onChange={setDraft}
                    placeholder={placeholder}
                    isReadOnly={pending}
                    isInvalid={error !== undefined}
                    autoSelect
                />
                <FormField.Error>{error}</FormField.Error>
            </FormField>
        </DialogLayout>
    );
}
