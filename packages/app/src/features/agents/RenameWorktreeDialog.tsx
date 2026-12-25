import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

interface RenameWorktreeProps {
    name: string;
    placeholder: string;
    onSave: (name: string) => void;
}

export function openRenameWorktree(props: RenameWorktreeProps): void {
    openFormDialog({ width: 420, component: <RenameWorktreeForm {...props} /> });
}

function RenameWorktreeForm({ name, placeholder, onSave }: RenameWorktreeProps) {
    const { modal } = useModalContext();
    const [draft, setDraft] = useState(name);
    const changed = draft.trim() !== name;

    return (
        <DialogLayout
            title={m.desktop_worktree_rename()}
            onSubmit={() => {
                if (!changed) return;
                onSave(draft.trim());
                modal.cancel();
            }}
            actions={
                <Button type="submit" color="contrast" fullWidth isDisabled={!changed}>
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
                    autoSelect
                />
            </FormField>
        </DialogLayout>
    );
}
