import { Button } from '@clowdy/components/Button';
import { Menu, MenuHeader, MenuItem, MenuSection, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Check, ChevronDown } from '@clowdy/icons/12';
import { Plus, Settings } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { openCreateOrganizationDialog } from '../features/settings/organization/createOrganization';
import { OrganizationIcon } from '../shared/OrganizationIcon';
import { useRootStore } from '../stores';
import styles from './OrganizationSwitcher.module.css';

/**
 * Root Organization context switcher in the title bar: visible only when the account belongs to 2+ Organizations,
 * scoping visible Spaces and Cloud Organization settings cleanly without extra chrome for solo users.
 */
export const OrganizationSwitcher = observer(function OrganizationSwitcher() {
    const root = useRootStore();
    if (root.organizations.length < 2) return null;

    const active = root.activeOrganization;
    if (!active) return null;

    return (
        <MenuTrigger>
            <Button
                variant="filling"
                size="sm"
                className={styles.trigger}
                aria-label={m.web_organization_label({ name: active.name })}
            >
                <OrganizationIcon organization={active} />
                <span className={styles.label}>{active.name}</span>
                <ChevronDown aria-hidden width={10} height={10} />
            </Button>
            <Popover placement="bottom start" width={236}>
                <Menu
                    aria-label={m.web_organizations()}
                    size="sm"
                    onAction={key => {
                        const action = String(key);
                        if (action === '__settings__') {
                            root.ui.openOrganizationSettings(active.id, 'organization', null);
                            return;
                        }
                        if (action === '__create__') {
                            openCreateOrganizationDialog(root, created => root.setActiveOrganization(created.id));
                            return;
                        }
                        root.setActiveOrganization(action);
                    }}
                >
                    <MenuSection>
                        <MenuHeader>{m.web_organizations()}</MenuHeader>
                        {root.organizations.map(org => (
                            <MenuItem
                                key={org.id}
                                id={org.id}
                                text={org.name}
                                icon={<OrganizationIcon organization={org} />}
                                endAffix={org.id === active.id ? <Check /> : undefined}
                            />
                        ))}
                    </MenuSection>
                    <MenuSeparator />
                    <MenuItem id="__settings__" text={m.web_organization_settings()} icon={<Settings />} />
                    {root.webAuth?.capabilities.canCreateOrganization && (
                        <MenuItem id="__create__" text={m.desktop_space_create_organization()} icon={<Plus />} />
                    )}
                </Menu>
            </Popover>
        </MenuTrigger>
    );
});
