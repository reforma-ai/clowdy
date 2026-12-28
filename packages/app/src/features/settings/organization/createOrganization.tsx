import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';
import { useState } from 'react';

import { useDialogRequest } from './useDialogRequest';

import type { BackendBrowserOrganization } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';
import type { RootStore } from '../../../stores';

/** Asks for a name and creates an organization, which `onCreated` then shows. */
export function openCreateOrganizationDialog(
    root: RootStore,
    onCreated: (organization: BackendBrowserOrganization) => void
): void {
    const { webAuth } = root;
    if (!webAuth) return;
    openFormDialog({
        width: 440,
        component: <CreateOrganizationDialog root={root} webAuth={webAuth} onCreated={onCreated} />,
    });
}

function CreateOrganizationDialog({
    root,
    webAuth,
    onCreated,
}: {
    root: RootStore;
    webAuth: WebAuthBridge;
    onCreated: (organization: BackendBrowserOrganization) => void;
}) {
    const { modal } = useModalContext();
    const [name, setName] = useState('');
    const { pending, error, run } = useDialogRequest(webAuth);

    const submit = () =>
        run(async () => {
            if (!name.trim()) return;
            const created = await webAuth.request<BackendBrowserOrganization>('organizations', { name: name.trim() });
            await Promise.allSettled([root.backends?.refresh(), root.refreshSharedSpaces(true)]);
            // The account may not have answered: the new organization is known all the same.
            if (!root.organizations.some(org => org.id === created.id)) {
                runInAction(() => {
                    root.organizations = [...root.organizations, created];
                });
            }
            onCreated(created);
            modal.cancel();
        });

    return (
        <DialogLayout
            title={m.web_create_organization()}
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="contrast" isDisabled={!name.trim()} isPending={pending}>
                    {m.web_create_organization()}
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.web_organization_name()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.web_organization_name()}
                    value={name}
                    onChange={setName}
                    maxLength={200}
                    isDisabled={pending}
                    autoFocus
                />
            </FormField>
            {error && (
                <Text variant="sm" color="danger" role="alert">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
