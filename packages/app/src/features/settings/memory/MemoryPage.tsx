import { GridList, GridListItem } from '@clowdy/components/List';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { User } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useRootStore } from '../../../stores';
import { connectionName } from '../../backends/backendsView';
import { MemoryNotesPage } from './MemoryNotes';
import styles from './MemoryPage.module.css';
import { MemoryCounts, memoryScopes, PERSONAL_SCOPE } from './memoryStore';

/**
 * Settings > Memory: the one switch for agent memory, then "About you" and every Space with its note count. Choosing one opens its notes
 * over the page, on the settings stack.
 */
export const MemoryPage = observer(function MemoryPage() {
    const root = useRootStore();
    const { backends, memory } = root;
    const { stack, push } = useSettingsLayout();
    const [counts] = useState(() => backends && new MemoryCounts(backends));
    const scopes = memoryScopes(root);
    const open = scopes.find(scope => scope.key === stack[0]?.id);
    const onTop = stack.length === 0;
    const scopeKeys = scopes.map(scope => `${scope.key}@${scope.connection.id}`).join('|');

    // Counts again whenever the list shows anew: a note made or deleted in a sub-page changes them.
    useEffect(() => {
        if (onTop) void counts?.refresh(scopes);
    }, [counts, onTop, scopeKeys]);

    const toggle = async (enabled: boolean) => {
        if (!(await memory.setEnabled(enabled))) toast.error({ message: m.desktop_memory_switch_failed() });
    };

    return (
        <>
            <SettingsLayout.Pane paneKey={open?.key}>{open && <MemoryNotesPage scope={open} />}</SettingsLayout.Pane>
            <SettingsLayout.Page description={m.desktop_memory_description()}>
                {!root.cloudOnly && (
                    <SettingsLayout.Card>
                        <SettingsLayout.Row
                            title={m.desktop_memory_use()}
                            description={
                                memory.supported ? m.desktop_memory_use_description() : m.desktop_memory_unsupported()
                            }
                        >
                            <Switch
                                size="sm"
                                isSelected={memory.enabled}
                                isDisabled={!memory.supported}
                                onChange={enabled => void toggle(enabled)}
                            />
                        </SettingsLayout.Row>
                    </SettingsLayout.Card>
                )}
                <SettingsLayout.Section title={m.desktop_memory_notes()}>
                    {scopes.length === 0 ? (
                        <SettingsLayout.EmptyCard label={m.desktop_memory_no_scopes()} />
                    ) : (
                        <SettingsLayout.Card>
                            <div className={styles.list}>
                                <GridList aria-label={m.desktop_memory_notes()} keyboardNavigationBehavior="tab">
                                    {scopes.map(scope => {
                                        const count = counts?.countOf(scope);

                                        return (
                                            <GridListItem
                                                key={scope.key}
                                                id={scope.key}
                                                textValue={scope.label}
                                                text={scope.label}
                                                stacked
                                                icon={
                                                    scope.project ? <ProjectIcon project={scope.project} /> : <User />
                                                }
                                                description={
                                                    scope.key === PERSONAL_SCOPE
                                                        ? m.desktop_memory_about_you_description()
                                                        : connectionName(scope.connection)
                                                }
                                                endAffix={
                                                    count !== undefined && (
                                                        <Text variant="sm" color="secondary">
                                                            {m.desktop_memory_note_count({ count })}
                                                        </Text>
                                                    )
                                                }
                                                onAction={() => push({ id: scope.key, label: scope.label })}
                                            />
                                        );
                                    })}
                                </GridList>
                            </div>
                        </SettingsLayout.Card>
                    )}
                </SettingsLayout.Section>
            </SettingsLayout.Page>
        </>
    );
});
