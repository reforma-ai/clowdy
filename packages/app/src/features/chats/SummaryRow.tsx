import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleMotionContent } from '@clowdy/components/Collapsible';
import { MenuTrigger } from '@clowdy/components/List';
import { Popover, useContextMenu } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown as ChevronDownSmall, ChevronRight as ChevronRightSmall } from '@clowdy/icons/8';
import { ChevronDown, More } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { type InfoPanelGroupId, infoPanelPreferences } from './infoPanelPreferences';
import styles from './SummaryRow.module.css';
import { useCloseSummary } from './summaryContext';

import type { MouseEvent, ReactNode, Ref } from 'react';

/**
 * A group of the chat summary: a heading with an optional summary at its right, and its rows under it. Every group of the popover is this one, so the blocks read as one
 * family: the place's, the context's, the changes', the pull requests' and the work's. `label` names the group for a screen reader when it differs from the title.
 */
export const SummaryGroup = observer(function SummaryGroup({
    title,
    summary,
    label = title,
    headingInset = true,
    collapseId,
    children,
}: {
    title: string;
    summary?: ReactNode;
    label?: string;
    headingInset?: boolean;
    collapseId?: InfoPanelGroupId;
    children: ReactNode;
}) {
    const collapsible = collapseId !== undefined;
    const expanded = collapseId === undefined ? true : !infoPanelPreferences.isCollapsed(collapseId);

    return (
        <div
            role="group"
            aria-label={label}
            className={styles.group}
            data-collapsible={collapsible || undefined}
            data-collapsed={collapsible && !expanded ? true : undefined}
        >
            <div className={styles.heading} data-inset={headingInset ? undefined : 'false'}>
                {collapseId ? (
                    <button
                        type="button"
                        className={styles.headingToggle}
                        aria-expanded={expanded}
                        onClick={() => infoPanelPreferences.toggleCollapsed(collapseId)}
                    >
                        <span className={styles.headingChevron} aria-hidden="true">
                            {expanded ? <ChevronDownSmall /> : <ChevronRightSmall />}
                        </span>
                        <Text variant="xs" weight="medium" className={styles.title}>
                            {title}
                        </Text>
                    </button>
                ) : (
                    <Text variant="xs" weight="medium" className={styles.title}>
                        {title}
                    </Text>
                )}
                {summary && (
                    <Text
                        variant="xs"
                        color="secondary"
                        className={styles.summary}
                        title={typeof summary === 'string' ? summary : undefined}
                    >
                        {summary}
                    </Text>
                )}
            </div>
            {collapseId ? (
                <Collapsible as="Fragment" open={expanded}>
                    <CollapsibleMotionContent>
                        <div className={styles.groupBody}>{children}</div>
                    </CollapsibleMotionContent>
                </Collapsible>
            ) : (
                children
            )}
        </div>
    );
});

/** A group of groups that stand together under one name for a screen reader (the work in progress: the agents and the background work). */
export function SummaryStack({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div role="group" aria-label={label} className={styles.stack}>
            {children}
        </div>
    );
}

/** What a menu can shut: `done` the menu and the summary, for the item that opens something else or copies; `close` the menu alone, for the item that goes on in the summary. */
export interface SummaryMenuControls {
    done: () => void;
    close: () => void;
}

/** What a row's menu is made of: it is built when the menu opens. */
export interface SummaryRowMenu {
    /** Names the "…" button for a screen reader: `More for <the row>`. */
    label: string;
    /** The menu to put in a popover. It is not drawn while the menu is shut. */
    render: (controls: SummaryMenuControls) => ReactNode;
    /** A press on the row opens this menu, in place of doing an action of its own: there is no "…" button then, and the right click opens the same menu. */
    opensOnPress?: boolean;
    /** Lets the anchored Workspace menu size to the shared menu contents. */
    fitContent?: boolean;
}

export interface SummaryRowProps {
    icon?: ReactNode;
    /** The row's text. */
    children: ReactNode;
    /** Optional action rendered directly beside the label before `detail`. */
    inlineAction?: ReactNode;
    /** Numbers or a short status at the row's right, muted. */
    detail?: ReactNode;
    /** What a screen reader hears of the row when the text and the numbers say too little or too much. */
    pressLabel?: string;
    /** The row unfolds: a chevron at its end shows which way it stands. */
    expanded?: boolean;
    /** The row's main action. A row without it and without a menu that opens on press only says something. */
    onPress?: () => void;
    /** The row is off: it is drawn, with the words of the line under it, and does nothing. */
    isDisabled?: boolean;
    /** What a hover on the row tells: what the press would do. */
    tooltip?: ReactNode;
    /** A line under the row, in the width of the row and out of its press target (a press on it is a press on the row): the context's bar, the reason a row is off. */
    footer?: ReactNode;
    /** The words of a button at the row's end, shown on hover or focus (`Stop`). */
    action?: string;
    actionLabel?: string;
    onAction?: () => void;
    isActionPending?: boolean;
    menu?: SummaryRowMenu;
    /** The row's press target, which a popover of the caller's own can be anchored to. */
    pressRef?: Ref<HTMLButtonElement | HTMLAnchorElement | null>;
    /** Drawn inside the row and out of its flow: the popovers the caller opens from it. */
    after?: ReactNode;
    /** The row's own mark for tests and styling. */
    'data-testid'?: string;
}

/**
 * One row of the chat summary: an icon, a line of text, and numbers at its right. A press does the row's main action; a "…" button on hover or focus and a right click open the
 * menu with the rest (`menu`), and a row whose press is the menu has the right click only. A chevron stands at the end of a row that unfolds, and a text button (`Stop`) of a row that
 * stops something. Every item of a menu shuts the summary through `done`: the row is in the popover, and what it opens is somewhere else.
 */
export function SummaryRow({
    icon,
    children,
    inlineAction,
    detail,
    pressLabel,
    expanded,
    onPress,
    isDisabled = false,
    tooltip,
    footer,
    action,
    actionLabel,
    onAction,
    isActionPending,
    menu,
    pressRef,
    after,
    'data-testid': testId,
}: SummaryRowProps) {
    const closeSummary = useCloseSummary();
    const contextMenu = useContextMenu();
    const [isMenuOpen, setIsMenuOpen] = useState(false);
    const opensOnPress = menu?.opensOnPress === true;
    const hasMoreButton = menu !== undefined && !opensOnPress;
    const close = () => {
        contextMenu.close();
        setIsMenuOpen(false);
    };
    const controls: SummaryMenuControls = {
        close,
        done: () => {
            close();
            closeSummary();
        },
    };
    // A right click inside a menu or the picker of this row bubbles to it through React's tree, though they are drawn elsewhere: only a click on the row itself opens its menu.
    const onContextMenu = (event: MouseEvent<HTMLDivElement>) => {
        if (event.currentTarget.contains(event.target as Node)) contextMenu.areaProps.onContextMenu(event);
    };
    const content = (
        <>
            {icon && (
                <span className={styles.icon} aria-hidden>
                    {icon}
                </span>
            )}
            <Text variant="xs" className={styles.text} data-has-inline-action={inlineAction ? true : undefined}>
                {children}
            </Text>
            {inlineAction && <span className={styles.inlineAction}>{inlineAction}</span>}
            {detail && (
                <Text variant="xs" className={styles.detail}>
                    {detail}
                </Text>
            )}
            {expanded !== undefined && <ChevronDown className={styles.chevron} aria-hidden data-expanded={expanded} />}
        </>
    );
    const pressable = onPress !== undefined || opensOnPress;
    const press = pressable ? (
        <Button
            variant="transparent"
            color="inherit"
            size="unset"
            ref={pressRef}
            className={styles.press}
            contentClassName={styles.pressContent}
            aria-label={pressLabel}
            aria-expanded={expanded}
            isDisabled={isDisabled}
            tooltip={tooltip}
            tooltipPlacement="bottom"
            onPress={onPress}
        >
            {content}
        </Button>
    ) : (
        <span className={styles.press}>{content}</span>
    );

    return (
        <div
            className={styles.row}
            data-testid={testId}
            data-pressable={pressable ? true : undefined}
            data-disabled={isDisabled ? true : undefined}
            data-has-menu={hasMoreButton ? true : undefined}
            data-has-action={action ? true : undefined}
            data-open={isMenuOpen || contextMenu.isOpen || undefined}
            onContextMenu={menu ? onContextMenu : undefined}
        >
            {opensOnPress && menu ? (
                <MenuTrigger isOpen={isMenuOpen} onOpenChange={setIsMenuOpen}>
                    {press}
                    <Popover placement="bottom start" spacing="xs" width={280}>
                        {menu.render(controls)}
                    </Popover>
                </MenuTrigger>
            ) : (
                press
            )}
            {action && (
                <Button
                    size="xs"
                    variant="ghost"
                    color="secondary"
                    className={styles.action}
                    aria-label={actionLabel}
                    isDisabled={!onAction}
                    isPending={isActionPending}
                    onPress={onAction}
                >
                    {action}
                </Button>
            )}
            {hasMoreButton && menu && (
                <MenuTrigger isOpen={isMenuOpen} onOpenChange={setIsMenuOpen}>
                    <Button
                        variant="filling"
                        color="secondary"
                        size="xs"
                        iconOnly
                        className={styles.more}
                        aria-label={menu.label}
                        tooltip={m.desktop_conversation_more()}
                    >
                        <More />
                    </Button>
                    <Popover placement="bottom end" spacing="xs" width={280}>
                        {menu.render(controls)}
                    </Popover>
                </MenuTrigger>
            )}
            {footer && <div className={styles.footer}>{footer}</div>}
            {after}
            {menu && contextMenu.isOpen && (
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs" width={280}>
                    {menu.render(controls)}
                </Popover>
            )}
        </div>
    );
}

/** A row that only says something, muted: why a group has nothing to list. */
export function SummaryNote({ children, icon, title }: { children: ReactNode; icon?: ReactNode; title?: string }) {
    return (
        <SummaryRow icon={icon}>
            <span className={styles.note} title={title}>
                {children}
            </span>
        </SummaryRow>
    );
}
