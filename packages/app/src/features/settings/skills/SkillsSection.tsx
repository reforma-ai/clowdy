import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { ShimmerBlock } from '@clowdy/components/Shimmer';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { AttentionTriangle, Globe } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { ProjectIcon } from '../../../shared/ProjectIcon';
import { useRootStore } from '../../../stores';
import { daemonProjects, useTargetTransport } from '../../../stores/daemonScope';
import { ReadFailed } from '../ReadFailed';
import { RecommendedSkill } from './RecommendedSkill';
import { SkillRow } from './SkillRow';
import styles from './SkillsSection.module.css';
import { useSkills } from './useSkills';

import type { SkillEntry } from '@clowdy/protocol';

export const SkillsSection = observer(function SkillsSection() {
    const root = useRootStore();
    const projects = daemonProjects(root, useTargetTransport());
    const [selected, setSelected] = useState('global');
    const { scope, pending, reload, toggle } = useSkills(projects);
    const project = projects.find(item => item.id === selected);
    const selectedId = project?.id ?? '';
    const global = scope('');
    const active = scope(selectedId);
    const entries = (id: string, source: SkillEntry['source']) => {
        const state = scope(id);
        return state.status === 'ready' ? state.catalog.entries.filter(entry => entry.source === source) : undefined;
    };
    const system = entries('', 'system');
    const shown = entries(selectedId, selectedId ? 'project' : 'user');
    const options = [
        {
            id: 'global',
            name: m.desktop_settings_global_skills(),
            count: entries('', 'user')?.length,
            project: undefined,
        },
        ...projects.map(item => ({
            id: item.id,
            name: item.name,
            count: entries(item.id, 'project')?.length,
            project: item,
        })),
    ];
    const rows = (skills: SkillEntry[]) =>
        skills.map(skill => (
            <SkillRow
                key={skill.id}
                skill={skill}
                isPending={pending.has(skill.name)}
                sourceFolder={
                    skill.source === 'project' && project && project.folders.length > 1 && skill.path
                        ? project.folders
                              .filter(folder => {
                                  const root = folder.path.replaceAll('\\', '/').replace(/\/$/, '');
                                  return skill.path!.replaceAll('\\', '/').startsWith(`${root}/`);
                              })
                              .sort((a, b) => b.path.length - a.path.length)[0]?.path
                        : undefined
                }
                isDisabled={
                    skill.source === 'system' &&
                    global.status === 'ready' &&
                    (!global.catalog.systemEnabled || pending.has('clowdy:*'))
                }
                onToggle={enabled => void toggle(skill.name, enabled)}
            />
        ));
    const error = (message: string) => (
        <ReadFailed message={m.desktop_skills_could_not_be_loaded_error({ error: message })} onRetry={reload} />
    );
    const warnings = active.status === 'ready' ? active.catalog.warnings : [];

    return (
        <SettingsLayout.Page
            description={m.desktop_settings_copy_skills_give_agents_instructions_for_specific_kinds_of_work()}
        >
            <RecommendedSkill onInstalled={reload} revision={root.skillsRevision} />
            {warnings.length > 0 && (
                <Alert color="warning" role="status">
                    <AlertIcon>
                        <AttentionTriangle />
                    </AlertIcon>
                    <AlertDescription>
                        <ul className={styles.warnings}>
                            {warnings.map(warning => (
                                <li key={warning}>{warning}</li>
                            ))}
                        </ul>
                    </AlertDescription>
                </Alert>
            )}
            <SettingsLayout.Section
                searchId="skills.system"
                title={m.desktop_settings_copy_system_skills()}
                aside={
                    system && (
                        <Text variant="xs" color="secondary">
                            {system.length}
                        </Text>
                    )
                }
                description={m.desktop_settings_copy_bundled_with_clowdy_to_guide_agents()}
            >
                {global.status === 'loading' ? (
                    <SystemSkeleton />
                ) : global.status === 'failed' ? (
                    error(global.message)
                ) : (
                    <SettingsLayout.Card as="ul" divided>
                        <SettingsLayout.Row
                            as="li"
                            searchId="skills.enable-system"
                            title={m.desktop_settings_copy_enable_system_skills()}
                            description={m.desktop_settings_copy_changes_apply_to_new_agent_sessions()}
                        >
                            <Switch
                                size="sm"
                                aria-label={m.desktop_settings_copy_enable_system_skills()}
                                isSelected={global.catalog.systemEnabled}
                                isPending={pending.has('clowdy:*')}
                                onChange={enabled => void toggle('clowdy:*', enabled)}
                            />
                        </SettingsLayout.Row>
                        {rows(system ?? [])}
                    </SettingsLayout.Card>
                )}
            </SettingsLayout.Section>
            <SettingsLayout.Section
                searchId="skills.custom"
                title={m.desktop_settings_extra_skills()}
                action={
                    <Select
                        aria-label={m.desktop_settings_extra_skills_scope()}
                        size="sm"
                        icon={project ? <ProjectIcon project={project} /> : <Globe />}
                        items={options}
                        selectedKey={selectedId || 'global'}
                        onSelectionChange={(key: unknown) => typeof key === 'string' && setSelected(key)}
                    >
                        {item => (
                            <ListBoxItem
                                id={item.id}
                                text={`${item.name}${item.count === undefined ? '' : ` (${item.count})`}`}
                                icon={item.project ? <ProjectIcon project={item.project} /> : <Globe />}
                            />
                        )}
                    </Select>
                }
                description={
                    project ? m.desktop_skills_from_name({ name: project.name }) : m.desktop_skills_from_this_computer()
                }
            >
                {active.status === 'loading' ? (
                    <div role="status" aria-label={m.desktop_settings_extra_loading_skills()}>
                        <SettingsLayout.Card>
                            <SettingsLayout.Block>
                                <ShimmerBlock className={styles.skeletonLine} />
                            </SettingsLayout.Block>
                        </SettingsLayout.Card>
                    </div>
                ) : active.status === 'failed' ? (
                    error(active.message)
                ) : shown?.length ? (
                    <SettingsLayout.Card as="ul" divided>
                        {rows(shown)}
                    </SettingsLayout.Card>
                ) : (
                    <SettingsLayout.EmptyCard
                        label={
                            project
                                ? m.desktop_no_skills_found_in_name({ name: project.name })
                                : m.desktop_no_global_skills_found()
                        }
                    />
                )}
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
});

function SystemSkeleton() {
    return (
        <div role="status" aria-label={m.desktop_settings_skills_loading_system()}>
            <SettingsLayout.Card divided>
                {[0, 1, 2].map(row => (
                    <SettingsLayout.Block key={row} className={styles.skeletonRow}>
                        <div className={styles.skeletonBody}>
                            <ShimmerBlock className={styles.skeletonTitle} />
                            <ShimmerBlock className={styles.skeletonLine} />
                            {row > 0 && <ShimmerBlock className={styles.skeletonLineShort} />}
                        </div>
                        <ShimmerBlock className={styles.skeletonSwitch} />
                    </SettingsLayout.Block>
                ))}
            </SettingsLayout.Card>
        </div>
    );
}
