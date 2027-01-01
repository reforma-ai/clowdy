import { Button } from '@clowdy/components/Button';
import { Chip, type ChipTone } from '@clowdy/components/Chip';
import { CollapsibleMotionContent } from '@clowdy/components/Collapsible';
import { GridList, GridListItem, Menu, MenuItem } from '@clowdy/components/List';
import { Popover, PopoverScroll, useContextMenu } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip, TooltipContent, TooltipTrigger } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, EyeOff } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { use, useCallback, useId, useRef, useState } from 'react';
import { Focusable } from 'react-aria-components';

import { useOptionalRootStore } from '../../stores';
import styles from './ComposerBanner.module.css';
import { composerBannerPreferences, type SummaryBlock } from './composerBannerPreferences';
import motionStyles from './SummaryListMotion.module.css';
import { ComposerBannerVariantContext } from './summaryContext';

import type { ButtonProps } from '@clowdy/components/Button';
import type { DragEvent, HTMLAttributes, KeyboardEvent, MouseEvent, ReactNode } from 'react';

export { useCloseSummary } from './summaryContext';

function isBannerMenuTarget(event: MouseEvent | KeyboardEvent): boolean {
    const target = event.target;
    return (
        !event.defaultPrevented &&
        target instanceof Element &&
        event.currentTarget.contains(target) &&
        !target.closest('input, textarea, [data-native-context-menu]') &&
        !(target instanceof HTMLElement && target.isContentEditable)
    );
}

/** The plate above the message box or at the end of a conversation that status rows sit on. */
export function ComposerBanner({
    bannerBlock,
    className,
    children,
    onContextMenu,
    onKeyDownCapture,
    ...props
}: HTMLAttributes<HTMLDivElement> & {
    /** Identifies the Chat banners setting controlled by right-click / long-press Hide. */
    bannerBlock?: SummaryBlock;
}) {
    const variant = use(ComposerBannerVariantContext);
    const root = useOptionalRootStore();
    const contextMenu = useContextMenu();
    const canHide = bannerBlock !== undefined && variant !== 'popover';

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
        onContextMenu?.(event);
        if (!canHide || !isBannerMenuTarget(event)) return;
        const selection = event.currentTarget.ownerDocument.getSelection();
        if (selection && !selection.isCollapsed && selection.containsNode(event.target as Node, true)) return;
        contextMenu.areaProps.onContextMenu(event);
    };

    const handleKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
        onKeyDownCapture?.(event);
        if (!canHide) return;
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        if (!isBannerMenuTarget(event)) return;
        event.preventDefault();
        event.stopPropagation();
        const { left, bottom } = (event.target as Element).getBoundingClientRect();
        contextMenu.openAt(left, bottom, event.currentTarget.ownerDocument);
    };

    const hideBanner = () => {
        if (!bannerBlock) return;
        contextMenu.close();
        composerBannerPreferences.setVisibility(bannerBlock, 'hidden');
        toast.info({
            title: m.desktop_chat_banner_hidden_title(),
            message: m.desktop_chat_banner_hidden_message(),
            ...(root && {
                action: {
                    label: m.desktop_workspace_settings(),
                    onPress: () => root.ui.openSettings('chat', 'chat.above-composer'),
                },
            }),
        });
    };

    return (
        <>
            <div
                className={cn(styles.root, className)}
                data-variant={variant}
                onContextMenu={canHide || onContextMenu ? handleContextMenu : undefined}
                onKeyDownCapture={canHide || onKeyDownCapture ? handleKeyDownCapture : undefined}
                {...props}
            >
                {children}
            </div>
            {canHide && contextMenu.isOpen && (
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                    <PopoverScroll>
                        <Menu
                            aria-label={m.desktop_settings_copy_above_the_composer()}
                            size="sm"
                            autoFocus="first"
                            onAction={key => {
                                if (key === 'hide') hideBanner();
                            }}
                        >
                            <MenuItem
                                id="hide"
                                icon={<EyeOff aria-hidden="true" />}
                                text={m.desktop_chat_banner_hide()}
                            />
                        </Menu>
                    </PopoverScroll>
                </Popover>
            )}
        </>
    );
}

/** The rows of agents or background work under a header: five fit, more scroll. */
export function ComposerBannerRows({ children }: { children: ReactNode }) {
    return <div className={styles.agentRows}>{children}</div>;
}

/** The list shared by the file and task disclosures. The summary supplies its own scroll area. */
export function ComposerBannerList({
    label,
    header,
    interactive = true,
    onAction,
    renderEmptyState,
    children,
    onDragStart,
    listRef,
}: {
    label: string;
    header?: ReactNode;
    interactive?: boolean;
    onAction?: (id: string) => void;
    renderEmptyState?: () => ReactNode;
    children: ReactNode;
    onDragStart?: (event: DragEvent<HTMLDivElement>) => void;
    listRef?: React.RefObject<HTMLDivElement | null>;
}) {
    const variant = use(ComposerBannerVariantContext);
    const list = (
        <div ref={listRef} onDragStartCapture={onDragStart}>
            <GridList
                aria-label={label}
                size="sm"
                interactive={interactive}
                className={styles.list}
                onAction={onAction ? key => onAction(String(key)) : undefined}
                renderEmptyState={renderEmptyState}
            >
                {children}
            </GridList>
        </div>
    );

    if (variant === 'popover')
        return (
            <CollapsibleMotionContent>
                <div className={styles.listRows} data-variant={variant}>
                    {header && <div className={styles.listNote}>{header}</div>}
                    {list}
                </div>
            </CollapsibleMotionContent>
        );

    return (
        <CollapsibleMotionContent>
            <Scrollable
                className={styles.listViewport}
                containerClass={styles.listScroll}
                contentClass={styles.listRows}
            >
                {header && <div className={styles.listNote}>{header}</div>}
                {list}
            </Scrollable>
        </CollapsibleMotionContent>
    );
}

export interface ComposerBannerStatusProps {
    children: ReactNode;
    icon?: ReactNode;
    /** Optional trailing status or progress, kept visible beside a truncated name. */
    detail?: ReactNode;
    progress?: ReactNode;
    /** Details shown on the status badge and when the row is focused. */
    detailTooltip?: string;
    /** The words of the row's button, such as `Stop`. No button without it. */
    action?: string;
    /** Accessible name when the visible action needs context. */
    actionLabel?: string;
    onAction?: () => void;
    /** The action runs: its button spins and takes no more presses. */
    isActionPending?: boolean;
    /** A press anywhere on the row but the button. The button then shows on hover or focus. */
    onPress?: () => void;
    /** What a screen reader hears for the pressable row. */
    pressLabel?: string;
    motion?: { key: string; phase: 'enter' | 'exit' | 'stable' };
}

/** One row of the plate: an icon, a line of text, and a button at its end. */
export function ComposerBannerStatus({
    children,
    icon,
    detail,
    progress,
    detailTooltip,
    action,
    actionLabel,
    onAction,
    isActionPending,
    onPress,
    pressLabel,
    motion,
}: ComposerBannerStatusProps) {
    const [tooltipOpen, setTooltipOpen] = useState(false);
    const id = useId();
    const variant = use(ComposerBannerVariantContext);
    const rowRef = useRef<HTMLDivElement | null>(null);
    const focusRow = useCallback(() => setTooltipOpen(true), []);
    const blurRow = useCallback(() => setTooltipOpen(false), []);
    const attachRow = useCallback(
        (row: HTMLDivElement | null) => {
            rowRef.current?.removeEventListener('focus', focusRow);
            rowRef.current?.removeEventListener('blur', blurRow);
            rowRef.current = row;
            row?.addEventListener('focus', focusRow);
            row?.addEventListener('blur', blurRow);
            if (detailTooltip) row?.setAttribute('aria-description', detailTooltip);
            else row?.removeAttribute('aria-description');
        },
        [focusRow, blurRow, detailTooltip]
    );
    if (variant === 'popover') {
        return (
            <GridListItem
                id={id}
                textValue={pressLabel ?? String(children)}
                aria-label={pressLabel}
                aria-description={detailTooltip}
                ref={attachRow}
                className={motion && motion.phase !== 'stable' ? motionStyles[motion.phase] : undefined}
                data-summary-row-key={motion?.key}
                isDisabled={motion?.phase === 'exit'}
                icon={icon}
                onAction={onPress}
                endAffix={
                    <span className={styles.details}>
                        {detail && detailTooltip ? (
                            <TooltipTrigger isOpen={tooltipOpen} onOpenChange={setTooltipOpen}>
                                <Focusable>
                                    <span className={styles.detail} role="img" aria-label={detailTooltip} tabIndex={-1}>
                                        <Text variant="xs">{detail}</Text>
                                    </span>
                                </Focusable>
                                <TooltipContent>{detailTooltip}</TooltipContent>
                            </TooltipTrigger>
                        ) : detail ? (
                            <Text variant="xs">{detail}</Text>
                        ) : null}
                        {progress && <Text variant="xs">{progress}</Text>}
                    </span>
                }
            >
                <Text slot="label" variant="xs" truncate>
                    {children}
                </Text>
            </GridListItem>
        );
    }
    const message = (
        <>
            {icon && (
                <span className={styles.icon} aria-hidden>
                    {icon}
                </span>
            )}
            <Text variant="xs" className={styles.text}>
                {children}
            </Text>
            {(detail || progress) && (
                <span className={styles.details}>
                    {detail && detailTooltip ? (
                        <TooltipTrigger isOpen={tooltipOpen} onOpenChange={setTooltipOpen}>
                            <Focusable>
                                <span className={styles.detail} role="img" aria-label={detailTooltip} tabIndex={-1}>
                                    <Text variant="xs">{detail}</Text>
                                </span>
                            </Focusable>
                            <TooltipContent>{detailTooltip}</TooltipContent>
                        </TooltipTrigger>
                    ) : detail ? (
                        <Text variant="xs" className={styles.detail}>
                            {detail}
                        </Text>
                    ) : null}
                    {progress && (
                        <Text variant="xs" className={styles.progress}>
                            {progress}
                        </Text>
                    )}
                </span>
            )}
        </>
    );

    return (
        <div
            className={styles.status}
            data-pressable={onPress ? true : undefined}
            data-has-action={action ? true : undefined}
        >
            {onPress ? (
                <button
                    type="button"
                    className={styles.press}
                    aria-label={pressLabel}
                    aria-description={detailTooltip}
                    onClick={onPress}
                    onFocus={() => setTooltipOpen(true)}
                    onBlur={() => setTooltipOpen(false)}
                >
                    {message}
                </button>
            ) : (
                message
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
        </div>
    );
}

interface ComposerBannerHeaderProps extends ButtonProps {
    icon?: ReactNode;
    /** A separate leading control positioned over the icon slot, such as an external link button. */
    leadingAction?: ReactNode;
    summary?: ReactNode;
    expanded: boolean;
    /** A separate control, such as Stop all, that does not toggle the rows. */
    action?: ReactNode;
}

/** Full-width disclosure with a summary and a chevron at the end. */
export function ComposerBannerHeader({
    children,
    className,
    contentClassName,
    icon,
    leadingAction,
    summary,
    expanded,
    action,
    ...props
}: ComposerBannerHeaderProps) {
    return (
        <div
            className={styles.header}
            data-has-action={action ? true : undefined}
            data-has-leading-action={leadingAction ? true : undefined}
        >
            <Button
                {...props}
                variant="filling"
                color="secondary"
                size="sm"
                className={cn(styles.disclosure, className)}
                contentClassName={cn(styles.headerContent, contentClassName)}
                aria-expanded={expanded}
            >
                {icon || leadingAction ? (
                    <span className={styles.headerLeading}>
                        {leadingAction ? (
                            <span className={styles.iconSpacer} aria-hidden />
                        ) : (
                            <span className={styles.icon} aria-hidden>
                                {icon}
                            </span>
                        )}
                        <Text variant="xs" weight="medium" className={styles.headerTitle}>
                            {children}
                        </Text>
                    </span>
                ) : (
                    <Text variant="xs" weight="medium" className={styles.headerTitle}>
                        {children}
                    </Text>
                )}
                <span className={styles.summary}>
                    {summary}
                    <ChevronDown className="chevron next" aria-expanded={expanded} aria-hidden />
                </span>
            </Button>
            {leadingAction && <span className={styles.headerLeadingAction}>{leadingAction}</span>}
            {action && <span className={styles.headerAction}>{action}</span>}
        </div>
    );
}

export type BannerSegmentStatus = 'completed' | 'in_progress' | 'pending' | 'failed' | 'cancelled' | 'skipped';

export interface BannerSegmentItem {
    key: string;
    label: string;
    status: BannerSegmentStatus;
    statusLabel: string;
    tone: ChipTone;
}

/** Compact pill progress indicators for banner headers, with a per-segment status tooltip. */
export function ComposerBannerSegments({
    items,
    ariaLabel,
    isStatic = false,
    onToggle,
}: {
    items: readonly BannerSegmentItem[];
    ariaLabel: string;
    isStatic?: boolean;
    onToggle?: () => void;
}) {
    return (
        <span
            className={styles.segments}
            data-static={isStatic || undefined}
            data-dense={items.length > 14 || undefined}
            role="group"
            aria-label={ariaLabel}
            onClick={isStatic ? undefined : onToggle}
        >
            {items.map(({ key, label, status, statusLabel, tone }) => (
                <Tooltip
                    key={key}
                    delay={150}
                    warmUp
                    placement="top"
                    nonInteractiveTrigger
                    content={
                        <span className={styles.segmentTip}>
                            <span>{label}</span>
                            <Chip shape="pill" tone={tone} className={styles.segmentTipStatus}>
                                {statusLabel}
                            </Chip>
                        </span>
                    }
                >
                    <span
                        className={styles.segmentHit}
                        role="img"
                        data-status={status}
                        aria-label={`${label}, ${statusLabel}`}
                    >
                        <span className={styles.segment} aria-hidden />
                    </span>
                </Tooltip>
            ))}
        </span>
    );
}
