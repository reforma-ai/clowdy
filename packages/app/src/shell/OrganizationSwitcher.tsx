import { Button } from '@clowdy/components/Button';
import { Menu, MenuHeader, MenuItem, MenuSection, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Check, ChevronDown } from '@clowdy/icons/12';
import { Business, HomeFilled } from '@clowdy/icons/14';
import { Settings } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';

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
            <Button variant="filling" size="sm" className={styles.trigger} aria-label={`Organization: ${active.name}`}>
                {active.personal ? (
                    <HomeFilled aria-hidden width={13} height={13} />
                ) : (
                    <Business aria-hidden width={14} height={14} />
                )}
                <span className={styles.label}>{active.name}</span>
                <ChevronDown aria-hidden width={10} height={10} />
            </Button>
            <Popover placement="bottom start" width={236}>
                <Menu
                    aria-label="Organizations"
                    size="sm"
                    onAction={key => {
                        const action = String(key);
                        if (action === '__settings__') {
                            root.ui.openOrganizationSettings(active.id, 'organization', null);
                            return;
                        }
                        root.setActiveOrganization(action);
                    }}
                >
                    <MenuSection>
                        <MenuHeader>Organizations</MenuHeader>
                        {root.organizations.map(org => (
                            <MenuItem
                                key={org.id}
                                id={org.id}
                                text={org.name}
                                icon={
                                    org.personal ? (
                                        <HomeFilled width={14} height={14} />
                                    ) : (
                                        <Business width={14} height={14} />
                                    )
                                }
                                endAffix={org.id === active.id ? <Check /> : undefined}
                            />
                        ))}
                    </MenuSection>
                    <MenuSeparator />
                    <MenuItem
                        id="__settings__"
                        text="Organization settings"
                        icon={<Settings width={14} height={14} />}
                    />
                </Menu>
            </Popover>
        </MenuTrigger>
    );
});
