import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { LinkChain } from '@clowdy/icons/14';

import { isInPickerPopover } from '../../shared/PickerPopover';
import styles from './DependenciesProperty.module.css';
import { DependencyList, type DependencyListProps } from './DependencyList';
import { PropertyPill } from './PropertyPill';
import { dependencyState } from './taskView';

/**
 * The tasks this one depends on, as a pill: "Dependencies" in the muted tone for none, else how many, in the warning tone while any of them is still open. A press opens the
 * dependency rows (`DependencyList`) in a popover: open one, take one off, or add one from its picker, which opens over the popover and leaves it open.
 */
export function DependenciesProperty(props: DependencyListProps) {
    const { ids, tasks, statuses, isReadOnly = false } = props;
    // Only a dependency on the board can still be open: one that is archived or gone blocks nothing.
    const open = ids.filter(id => {
        const dependency = tasks.get(id);

        return (
            dependency !== undefined &&
            !dependencyState(statuses.find(status => status.id === dependency.statusId)?.category).resolved
        );
    }).length;
    const text =
        ids.length === 0
            ? m.desktop_workspace_dependencies()
            : m.desktop_workspace_dependency_count({ count: ids.length });
    const spoken =
        ids.length === 0
            ? m.desktop_workspace_none()
            : open > 0
              ? m.desktop_workspace_dependencies_open({ text, count: open })
              : text;

    if (isReadOnly && ids.length === 0)
        return (
            <PropertyPill
                name={m.desktop_workspace_dependencies()}
                text={text}
                spoken={spoken}
                icon={<LinkChain />}
                isEmpty
                isStatic
            />
        );

    return (
        <PopoverTrigger>
            <PropertyPill
                name={m.desktop_workspace_dependencies()}
                text={text}
                spoken={spoken}
                icon={<LinkChain />}
                color={open > 0 ? 'warning' : undefined}
                isEmpty={ids.length === 0}
            />
            <Popover
                placement="bottom start"
                spacing="xs"
                aria-label={m.desktop_workspace_dependencies()}
                className={styles.popover}
                shouldCloseOnInteractOutside={element => !isInPickerPopover(element)}
            >
                <PopoverScroll maxHeight="min(60vh, 28rem)">
                    <DependencyList {...props} />
                </PopoverScroll>
            </Popover>
        </PopoverTrigger>
    );
}
