import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { FormField } from '@clowdy/components/FormField';
import { GridList, GridListItem, ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { delegationRoleMessages, isUntouchedRole } from '@clowdy/protocol';
import { useEffect, useState } from 'react';

import { i18nDaemon } from '../../../shared/i18nDaemon';
import styles from './CopyRolesDialog.module.css';
import listStyles from './ResourceAccessDialog.module.css';

import type { BackendBrowserOrganization, DelegationRoleProfile } from '@clowdy/protocol';

interface CopyRolesDialogProps {
    /** Where the roles go. */
    organization: BackendBrowserOrganization;
    /** The Organizations to copy from. Never empty. */
    sources: readonly BackendBrowserOrganization[];
    /** The roles the Organization has. */
    roles: readonly DelegationRoleProfile[];
    read: (organizationId: string) => Promise<readonly DelegationRoleProfile[]>;
    /** Answers what was wrong, and nothing when the roles are saved. */
    onCopy: (roles: readonly DelegationRoleProfile[]) => Promise<string | undefined>;
}

export function openCopyRolesDialog(props: CopyRolesDialogProps): void {
    openFormDialog({ width: 440, component: <CopyRolesDialog {...props} /> });
}

const labelOf = (role: DelegationRoleProfile) => i18nDaemon(role.label, delegationRoleMessages(role).labelMessage);

/** The keys of a saved role come in any order. */
const contentOf = (role: DelegationRoleProfile) =>
    JSON.stringify(role, (_key, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
            : value
    );

function CopyRolesDialog({ organization, sources, roles, read, onCopy }: CopyRolesDialogProps) {
    const { modal } = useModalContext();
    const [sourceId, setSourceId] = useState(sources[0]!.id);
    const [offered, setOffered] = useState<readonly DelegationRoleProfile[]>();
    const [chosen, setChosen] = useState<readonly string[]>([]);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const source = sources.find(({ id }) => id === sourceId)!;
    const replacedBy = (role: DelegationRoleProfile) => roles.find(({ id }) => id === role.id);

    useEffect(() => {
        let isOpen = true;
        setOffered(undefined);
        setChosen([]);
        setError('');
        void read(sourceId).then(
            found => {
                if (!isOpen) return;
                const different = found.filter(role => {
                    const here = roles.find(({ id }) => id === role.id);
                    return !here || contentOf(here) !== contentOf(role);
                });
                setOffered(different);
                // A role somebody wrote or changed is what is copied. A built-in one as it came would only undo a change here.
                setChosen(different.filter(role => !isUntouchedRole(role)).map(({ id }) => id));
            },
            () => isOpen && setError(m.org_roles_load_failed())
        );
        return () => {
            isOpen = false;
        };
    }, [sourceId]);

    const copy = async () => {
        if (pending || !offered) return;
        setPending(true);
        setError('');
        modal.setDismissable(false);
        const problem = await onCopy(offered.filter(({ id }) => chosen.includes(id)));
        modal.setDismissable(true);
        setPending(false);
        if (problem) setError(problem);
        else modal.cancel();
    };

    return (
        <DialogLayout
            title={m.org_roles_copy_title()}
            onSubmit={() => void copy()}
            actions={
                <Button type="submit" color="contrast" isPending={pending} isDisabled={chosen.length === 0}>
                    {m.org_roles_copy_action()}
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_connections_team()}</FormField.Label>
                <Select
                    aria-label={m.desktop_connections_team()}
                    selectedKey={sourceId}
                    isDisabled={pending}
                    onSelectionChange={(key: unknown) => setSourceId(String(key))}
                    items={sources}
                >
                    {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                </Select>
            </FormField>
            {offered?.length ? (
                <SettingsLayout.Card divided={false} className={listStyles.memberCard}>
                    <GridList
                        keyboardNavigationBehavior="tab"
                        dependencies={[chosen, pending]}
                        aria-label={m.org_roles_title()}
                        className={listStyles.memberList}
                        items={offered}
                    >
                        {role => {
                            const replaced = replacedBy(role);
                            return (
                                <GridListItem id={role.id} textValue={labelOf(role)}>
                                    <Slot as="div" slot="label">
                                        <Checkbox
                                            aria-label={labelOf(role)}
                                            isDisabled={pending}
                                            isSelected={chosen.includes(role.id)}
                                            onChange={next =>
                                                setChosen(
                                                    next ? [...chosen, role.id] : chosen.filter(id => id !== role.id)
                                                )
                                            }
                                        >
                                            <span className={styles.role}>
                                                <Text wrap="anywhere">{labelOf(role)}</Text>
                                                {replaced && (
                                                    <Text variant="xs" color="secondary" wrap="anywhere">
                                                        {m.org_roles_copy_replaces({
                                                            role: labelOf(replaced),
                                                            organization: organization.name,
                                                        })}
                                                    </Text>
                                                )}
                                            </span>
                                        </Checkbox>
                                    </Slot>
                                </GridListItem>
                            );
                        }}
                    </GridList>
                </SettingsLayout.Card>
            ) : offered ? (
                <SettingsLayout.EmptyCard label={m.org_roles_copy_same({ organization: source.name })} />
            ) : (
                !error && <SettingsLayout.Loading />
            )}
            {error && (
                <Text variant="sm" color="danger" role="alert">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
