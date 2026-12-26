import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Badge } from '@clowdy/components/Tag';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Attention } from '@clowdy/icons/12';
import { Cloud, Eye, EyeOff, Folder, More, Sliders, Trash } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { CommandHotkey } from '../../../hotkeys/CommandHotkey';
import { CardRow } from '../../../shared/CardRow';
import { PathText } from '../../../shared/PathText';
import { ProjectIcon } from '../../../shared/ProjectIcon';
import { projectSwitchCommand } from '../../../shell/projectSwitch';
import { backends, spaceSyncStatus } from '../../backends';
import styles from './ProjectRow.module.css';
import { holdingMarks } from './projectView';

import type { Project, ProjectInfo } from '@clowdy/protocol';
import type { ReactNode } from 'react';

const CONFIGURE = 'configure';
const OPEN = 'open';
const HIDE = 'hide';
const REMOVE = 'remove';

export interface ProjectRowProps {
    project: Project;
    info: ProjectInfo | undefined;
    /** Shows the project's page in Settings. */
    onManage: () => void;
    /** Leaves Settings for the project itself. */
    onOpen: () => void;
    /** The place of the project in the keys that switch to it (`projectSwitch`): its hint shows before the actions. Absent for a project past the last key. */
    slot?: number;
    /** Hides the Space on this device, or shows it again. Absent for the personal space. */
    onToggleHidden?: () => void;
    /** Absent for a Space of an account, which is deleted on its page, and for the personal space. */
    onRemove?: () => void;
    /** Says where the Space is, for one with no folder on this computer. */
    note?: string;
    /** The Space has no folder on this computer yet: a mark before the note says so. */
    isNotHere?: boolean;
    isHidden?: boolean;
}

interface ExceptionBadge {
    label: string;
    color: 'warning' | undefined;
    icon?: ReactNode;
}

function exceptionBadge(projectId: string): ExceptionBadge | undefined {
    if (!backends.available || !backends.loaded) return undefined;

    const { link, isSyncedRemote, isRemoteOffline, isAccountMismatch, needsSignIn } = spaceSyncStatus(
        backends,
        projectId
    );

    if (isSyncedRemote) return undefined;
    if (needsSignIn) return { label: m.desktop_connections_sign_in(), color: 'warning', icon: <Cloud /> };
    if (isRemoteOffline && !isAccountMismatch)
        return { label: m.desktop_connections_offline_title(), color: undefined, icon: <Cloud /> };
    if (!link && backends.workerStatus !== 'ready') return undefined;

    return link
        ? { label: m.desktop_connections_not_connected(), color: 'warning', icon: <Cloud /> }
        : { label: m.desktop_space_only_here(), color: undefined };
}

/**
 * One project of the list: what it holds as marks after its name, and where it is (its main folder, and how many it has besides). A click
 * opens its page in Settings, and its menu configures the project, opens it, hides it or removes it. The keys that open the project show before the menu's button.
 */
export const ProjectRow = observer(function ProjectRow({
    project,
    info,
    slot,
    onManage,
    onOpen,
    onToggleHidden,
    onRemove,
    note,
    isNotHere = false,
    isHidden = false,
}: ProjectRowProps) {
    const holdings = holdingMarks(info);
    const missing = info?.folders[0]?.exists === false;
    const path = project.folders[0]?.path;
    const more = project.folders.length - 1;
    const statusBadge = path === undefined ? undefined : exceptionBadge(project.id);

    return (
        <CardRow
            onPress={onManage}
            alwaysShowActions
            pressProps={{ 'data-project-id': project.id }}
            icon={<ProjectIcon project={project} size={20} />}
            title={
                <Text variant="md" weight="medium" truncate>
                    {project.name}
                </Text>
            }
            marks={
                <>
                    {isHidden && (
                        <Badge size="xs" icon={<EyeOff />} textValue={m.desktop_space_hidden()}>
                            {m.desktop_space_hidden()}
                        </Badge>
                    )}
                    {statusBadge && (
                        <Badge
                            size="xs"
                            color={statusBadge.color}
                            icon={statusBadge.icon}
                            textValue={statusBadge.label}
                        >
                            {statusBadge.label}
                        </Badge>
                    )}
                    {missing && (
                        <Badge size="xs" color="warning" textValue={m.desktop_folder_missing()}>
                            {m.desktop_folder_missing()}
                        </Badge>
                    )}
                    {holdings.map(text => (
                        <Badge key={text} size="xs" textValue={text}>
                            {text}
                        </Badge>
                    ))}
                </>
            }
            trailing={slot !== undefined ? <CommandHotkey id={projectSwitchCommand(slot)} /> : undefined}
            actions={
                <MenuTrigger>
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        iconOnly
                        aria-label={`${project.name} actions`}
                    >
                        <More />
                    </Button>
                    <Popover placement="bottom end" width={200}>
                        <Menu
                            aria-label={`${project.name} actions`}
                            size="md"
                            onAction={key => {
                                if (key === CONFIGURE) onManage();
                                else if (key === OPEN) onOpen();
                                else if (key === HIDE) onToggleHidden?.();
                                else if (key === REMOVE) onRemove?.();
                            }}
                        >
                            <MenuItem
                                id={CONFIGURE}
                                text={m.desktop_settings_delegation_configure()}
                                icon={<Sliders />}
                            />
                            <MenuItem id={OPEN} text={m.desktop_space_open()} icon={<Folder />} />
                            {onToggleHidden && (
                                <MenuItem
                                    id={HIDE}
                                    text={isHidden ? m.desktop_space_show_here() : m.desktop_space_hide_here()}
                                    icon={isHidden ? <Eye /> : <EyeOff />}
                                />
                            )}
                            {onRemove && <MenuSeparator />}
                            {onRemove && (
                                <MenuItem
                                    id={REMOVE}
                                    text={m.desktop_workspace_remove()}
                                    icon={<Trash />}
                                    isDanger
                                    isDisabled={(info?.activeRuns ?? 0) > 0}
                                />
                            )}
                        </Menu>
                    </Popover>
                </MenuTrigger>
            }
        >
            {path === undefined ? (
                note && (
                    <span className={styles.note}>
                        {isNotHere && <Attention aria-hidden className={styles.noteIcon} />}
                        <Text variant="sm" color="secondary" truncate>
                            {note}
                        </Text>
                    </span>
                )
            ) : (
                <span
                    className={styles.where}
                    title={more > 0 ? project.folders.map(folder => folder.path).join('\n') : path}
                >
                    <PathText path={path} variant="sm" color="secondary" />
                    {more > 0 && (
                        <Text variant="sm" color="secondary" className={styles.more}>
                            {m.desktop_settings_project_more_folders({ count: more })}
                        </Text>
                    )}
                </span>
            )}
        </CardRow>
    );
});
