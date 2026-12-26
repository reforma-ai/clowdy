import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { AnimatePresence, motion, useIsPresent, usePresenceData, useReducedMotion } from 'motion/react';
import { createContext, use, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { Box } from '../Box';
import { Breadcrumb } from '../Breadcrumb';
import { For } from '../For';
import { ListBox, ListBoxHeader, ListBoxItem, ListBoxSection } from '../List';
import { Scrollable } from '../Scrollable';
import { Show } from '../Show';
import { Text } from '../Text';
import {
    layerRest,
    type PaneExitInput,
    paneTransition,
    paneVariants,
    type SectionExitInput,
    sectionEnterTransition,
    sectionVariants,
} from './motion';
import { Block, Card, EmptyCard, ListActions, Row, RowActions, Section } from './SettingsKit';
import kitStyles from './SettingsKit.module.css';
import styles from './SettingsLayout.module.css';

import type { ReactNode } from 'react';
import type { ScrollableProps } from '../Scrollable';

const MotionScrollable = motion.create(Scrollable);

export interface SettingsNavItem {
    id: string;
    label: string;
    icon?: ReactNode;
    /** A heading over the item, shared with the ones after it that name the same group. Items with none stay as a flat list. */
    group?: string;
}

export interface SettingsStackItem {
    id: string;
    label: string;
}

interface SettingsLayoutContextValue {
    items: readonly SettingsNavItem[];
    edgeFade: ScrollableProps['edgeFade'];
    selectedId: string;
    select: (id: string) => void;
    stack: readonly SettingsStackItem[];
    push: (item: SettingsStackItem) => void;
    rename: (id: string, label: string) => void;
    pop: () => void;
    reset: () => void;
}

const SettingsLayoutContext = createContext<SettingsLayoutContextValue | null>(null);
const SettingsOverlayContext = createContext<HTMLElement | null>(null);
/** The line under the title, in the header: what `Intro` draws there, from wherever the page keeps it. */
const SettingsDescriptionContext = createContext<HTMLElement | null>(null);
/** The key of the pane whose content is being drawn, so an `Intro` in it knows it belongs to that pane and not to the page under it. */
const SettingsPaneContext = createContext<string | undefined>(undefined);
/** Tracks whether the enclosing section is still present and which direction it moves on exit. */
const SettingsSectionContext = createContext<{ isPresent: boolean; direction: number }>({
    isPresent: true,
    direction: 1,
});
export function useSettingsLayout(): SettingsLayoutContextValue {
    const ctx = use(SettingsLayoutContext);

    if (!ctx) {
        throw new Error('useSettingsLayout must be used inside SettingsLayout');
    }

    return ctx;
}

export interface SettingsLayoutProps {
    items: readonly SettingsNavItem[];
    /** Use the same solid CSS color as the settings surface for its scroll fades. */
    edgeFade?: ScrollableProps['edgeFade'];
    defaultSelected?: string;
    defaultStack?: readonly SettingsStackItem[];
    /** Makes the section the host's to hold: the layout shows this one and asks for a change through `onSelectedChange` (a section left with the leave guard's leave). */
    selectedId?: string;
    onSelectedChange?: (id: string) => void;
    /** Likewise for the nested views over the section, deepest last: `onStackChange` is told the whole stack that a push, a pop, a rename or leaving the section makes. */
    stack?: readonly SettingsStackItem[];
    onStackChange?: (stack: readonly SettingsStackItem[]) => void;
    className?: string;
    children: ReactNode;
}

function SettingsLayoutRoot({
    items,
    edgeFade = true,
    defaultSelected,
    defaultStack,
    selectedId: selectedIdProp,
    onSelectedChange,
    stack: stackProp,
    onStackChange,
    className,
    children,
}: SettingsLayoutProps) {
    const [ownSelectedId, setOwnSelectedId] = useState(defaultSelected ?? items[0]?.id ?? '');
    const [ownStack, setOwnStack] = useState<readonly SettingsStackItem[]>(() =>
        defaultStack ? [...defaultStack] : []
    );
    const selectedId = selectedIdProp ?? ownSelectedId;
    const stack = stackProp ?? ownStack;
    // The stack as the last change left it, so two changes in one turn (a push, then a rename of what was pushed) build on each other whoever holds the stack.
    const latestStack = useRef(stack);

    useEffect(() => {
        latestStack.current = stack;
    }, [stack]);

    const setSelectedId = (id: string) => {
        if (selectedIdProp === undefined) {
            setOwnSelectedId(id);
        }

        onSelectedChange?.(id);
    };

    const changeStack = (update: (current: readonly SettingsStackItem[]) => readonly SettingsStackItem[]) => {
        const next = update(latestStack.current);

        latestStack.current = next;

        if (stackProp === undefined) {
            setOwnStack(next);
        }

        onStackChange?.(next);
    };

    const select = (id: string) => {
        const changeTab = id !== selectedId;
        const clearStack = stack.length > 0;

        if (!changeTab && !clearStack) {
            return;
        }

        if (changeTab) {
            setSelectedId(id);
        }

        if (clearStack) {
            changeStack(() => []);
        }
    };

    const pop = () => {
        if (stack.length === 0) {
            return;
        }

        changeStack(current => current.slice(0, -1));
    };

    const reset = () => {
        if (stack.length === 0) {
            return;
        }

        changeStack(() => []);
    };

    return (
        <SettingsLayoutContext
            value={{
                items,
                edgeFade,
                selectedId,
                select,
                stack,
                push: item => changeStack(current => [...current, item]),
                rename: (id, label) => {
                    if (latestStack.current.some(item => item.id === id && item.label !== label)) {
                        changeStack(current =>
                            current.map(item => (item.id === id && item.label !== label ? { ...item, label } : item))
                        );
                    }
                },
                pop,
                reset,
            }}
        >
            <div className={cn(styles.root, className)}>{children}</div>
        </SettingsLayoutContext>
    );
}

export interface SettingsLayoutSidebarProps {
    title?: string;
    className?: string;
    'aria-label'?: string;
    footer?: ReactNode;
}

/** The items in runs that share a group, in order. A run with no group is a flat part of the list. */
function navRuns(items: readonly SettingsNavItem[]): Array<{ group?: string; items: SettingsNavItem[] }> {
    const runs: Array<{ group?: string; items: SettingsNavItem[] }> = [];

    for (const item of items) {
        const last = runs.at(-1);

        if (last && last.group === item.group) {
            last.items.push(item);
        } else {
            runs.push({ group: item.group, items: [item] });
        }
    }

    return runs;
}

const Sidebar = observer(function Sidebar({
    title,
    className,
    'aria-label': ariaLabel = m.common_settings_sections(),
    footer,
}: SettingsLayoutSidebarProps) {
    const { items, selectedId, select } = useSettingsLayout();

    return (
        <div className={cn(styles.sidebar, className)}>
            <Show when={title}>
                <Text variant="sm" color="secondary" className={styles.sidebarTitle}>
                    {title}
                </Text>
            </Show>
            <ListBox
                aria-label={ariaLabel}
                size="md"
                selectionMode="single"
                selectedKeys={[selectedId]}
                disallowEmptySelection
            >
                <For each={navRuns(items)}>
                    {(run, index) => {
                        const rows = run.items.map(item => (
                            <ListBoxItem
                                key={item.id}
                                id={item.id}
                                icon={item.icon}
                                textValue={item.label}
                                onPress={() => select(item.id)}
                            >
                                {item.label}
                            </ListBoxItem>
                        ));

                        return run.group === undefined ? (
                            rows
                        ) : (
                            <ListBoxSection key={`${index}:${run.group}`}>
                                <ListBoxHeader>{run.group}</ListBoxHeader>
                                {rows}
                            </ListBoxSection>
                        );
                    }}
                </For>
            </ListBox>
            <Show when={footer}>
                <div className={styles.sidebarFooter}>{footer}</div>
            </Show>
        </div>
    );
});

function Title() {
    const { items, selectedId, stack, reset } = useSettingsLayout();
    const rootLabel = items.find(item => item.id === selectedId)?.label ?? '';

    return (
        <Breadcrumb variant="heading-2" className={styles.title}>
            {stack.length === 0 ? (
                <Breadcrumb.Page key="root">{rootLabel}</Breadcrumb.Page>
            ) : (
                <Breadcrumb.Link key="root" onPress={reset}>
                    {rootLabel}
                </Breadcrumb.Link>
            )}
            <For each={stack}>{item => <Breadcrumb.Page key={item.id}>{item.label}</Breadcrumb.Page>}</For>
        </Breadcrumb>
    );
}

export interface SettingsLayoutPaneProps {
    paneKey?: string;
    className?: string;
    children: ReactNode;
}

function PaneLayer({
    paneKey,
    className,
    covered,
    edgeFade,
    reducedMotion,
    initialCustom,
    children,
}: {
    paneKey: string;
    className?: string;
    covered: boolean;
    edgeFade: ScrollableProps['edgeFade'];
    reducedMotion: boolean | null;
    initialCustom: PaneExitInput;
    children: ReactNode;
}) {
    const isPresent = useIsPresent();
    const presence = usePresenceData() as PaneExitInput | undefined;
    const custom = presence ?? initialCustom;

    return (
        <MotionScrollable
            className={cn(styles.overlay, className)}
            contentClass={cn(styles.scrollContent, styles.paneContent)}
            edgeFade={edgeFade}
            custom={custom}
            variants={paneVariants}
            initial={reducedMotion ? false : 'enter'}
            animate={layerRest(covered, reducedMotion)}
            exit={reducedMotion ? undefined : 'exit'}
            transition={paneTransition(reducedMotion)}
            data-exiting={!isPresent || undefined}
            inert={covered || !isPresent}
        >
            <SettingsPaneContext value={paneKey}>{children}</SettingsPaneContext>
        </MotionScrollable>
    );
}

/** Nested view over the content viewport. Previous layer stays mounted (scroll kept). */
function Pane({ paneKey, className, children }: SettingsLayoutPaneProps) {
    const { stack, edgeFade } = useSettingsLayout();
    const overlay = use(SettingsOverlayContext);
    const { isPresent: sectionPresent, direction } = use(SettingsSectionContext);
    const reducedMotion = useReducedMotion();
    const index = paneKey ? stack.findIndex(item => item.id === paneKey) : -1;
    const covered = index >= 0 && index < stack.length - 1;
    // When the enclosing section starts exiting, drop the pane key so it cross-fades out vertically with the section instead of sliding sideways over the incoming page.
    const activeKey = sectionPresent ? paneKey : undefined;
    const paneCustom: PaneExitInput = {
        direction,
        reducedMotion,
        sectionExiting: !sectionPresent,
    };

    if (!overlay) {
        return null;
    }

    return createPortal(
        <AnimatePresence initial={false} custom={paneCustom}>
            {activeKey ? (
                <PaneLayer
                    key={activeKey}
                    paneKey={activeKey}
                    className={className}
                    covered={covered}
                    edgeFade={edgeFade}
                    reducedMotion={reducedMotion}
                    initialCustom={paneCustom}
                >
                    {children}
                </PaneLayer>
            ) : null}
        </AnimatePresence>,
        overlay
    );
}

function SectionLayer({
    edgeFade,
    covered,
    reducedMotion,
    initialDirection,
    children,
}: {
    edgeFade: ScrollableProps['edgeFade'];
    covered: boolean;
    reducedMotion: boolean | null;
    initialDirection: number;
    children: ReactNode;
}) {
    const isPresent = useIsPresent();
    const presence = usePresenceData() as SectionExitInput | undefined;
    const exitInput = presence ?? { direction: initialDirection, reducedMotion };
    const wasCovered = useRef(covered);
    const usePaneTiming = covered || wasCovered.current;

    useEffect(() => {
        wasCovered.current = covered;
    }, [covered]);

    return (
        <SettingsSectionContext value={{ isPresent, direction: exitInput.direction }}>
            <MotionScrollable
                className={styles.scroll}
                contentClass={styles.scrollContent}
                edgeFade={edgeFade}
                custom={exitInput}
                variants={sectionVariants}
                initial={reducedMotion ? false : 'enter'}
                animate={layerRest(covered, reducedMotion)}
                exit={reducedMotion ? undefined : 'exit'}
                transition={usePaneTiming ? paneTransition(reducedMotion) : sectionEnterTransition(reducedMotion)}
                data-exiting={!isPresent || undefined}
                inert={covered || !isPresent}
            >
                {children}
            </MotionScrollable>
        </SettingsSectionContext>
    );
}

function Shell({
    className,
    action,
    footer,
    children,
}: {
    className?: string;
    action?: ReactNode;
    footer?: ReactNode;
    children: ReactNode;
}) {
    const { items, selectedId, stack, edgeFade } = useSettingsLayout();
    const [overlay, setOverlay] = useState<HTMLDivElement | null>(null);
    const [description, setDescription] = useState<HTMLDivElement | null>(null);
    const reducedMotion = useReducedMotion();
    const covered = stack.length > 0;
    const [selectionTrack, setSelectionTrack] = useState({ id: selectedId, direction: 1 });

    if (selectionTrack.id !== selectedId) {
        const prevIndex = items.findIndex(item => item.id === selectionTrack.id);
        const nextIndex = items.findIndex(item => item.id === selectedId);
        const direction = prevIndex >= 0 && nextIndex >= 0 && nextIndex < prevIndex ? -1 : 1;

        setSelectionTrack({ id: selectedId, direction });
    }

    const sectionExitInput: SectionExitInput = {
        direction: selectionTrack.direction,
        reducedMotion,
    };

    return (
        <SettingsOverlayContext value={overlay}>
            <SettingsDescriptionContext value={description}>
                <div className={cn(styles.content, className)}>
                    {/* The title, what the section is for, and its action are one block that stays put: only what is below it moves. */}
                    <div className={styles.header}>
                        <div className={styles.headerRow}>
                            <Title />
                            {action}
                        </div>
                        <div ref={setDescription} className={styles.description} />
                    </div>
                    <div ref={setOverlay} className={styles.viewport}>
                        <AnimatePresence initial={false} custom={sectionExitInput}>
                            <SectionLayer
                                key={selectedId}
                                edgeFade={edgeFade}
                                covered={covered}
                                reducedMotion={reducedMotion}
                                initialDirection={selectionTrack.direction}
                            >
                                {children}
                            </SectionLayer>
                        </AnimatePresence>
                    </div>
                    {footer}
                </div>
            </SettingsDescriptionContext>
        </SettingsOverlayContext>
    );
}

/**
 * What a section or a nested view is for. It is written where the page keeps its content, and drawn in the header under the title, with the title and the action
 * as one block that does not move when the page changes. Only the top layer's is drawn: the page's while no pane is open over it, and a pane's while that pane is the
 * last of the stack. Outside a `SettingsLayout` it is a plain line where it stands.
 */
function Intro({ className, children }: { className?: string; children: ReactNode }) {
    const layout = use(SettingsLayoutContext);
    const slot = use(SettingsDescriptionContext);
    const pane = use(SettingsPaneContext);
    const { isPresent: sectionPresent } = use(SettingsSectionContext);
    const text = (
        <Text color="secondary" className={cn(styles.descriptionText, className)}>
            {children}
        </Text>
    );

    if (!layout) {
        return text;
    }

    const top = layout.stack.at(-1)?.id;
    const active = sectionPresent && (pane === undefined ? layout.stack.length === 0 : pane === top);

    return slot && active ? createPortal(text, slot) : null;
}

/** The body of a settings page, as it scrolls under the window's title: what the page is for (drawn under the title, as `Intro`), then its sections, 24px apart. */
function Page({ description, children }: { description?: ReactNode; children?: ReactNode }) {
    return (
        <div className={kitStyles.page}>
            {description && <Intro>{description}</Intro>}
            {children}
        </div>
    );
}

function Empty({ children }: { children: ReactNode }) {
    return (
        <Box align="center" justify="center" gap="lg" grow fullWidth fullHeight>
            {children}
        </Box>
    );
}

export interface SettingsLayoutContentProps {
    headerRight?: ReactNode;
    /** Pinned under the scrolling pane. */
    footer?: ReactNode;
    className?: string;
    children: ReactNode;
}

function Content({ headerRight, footer, className, children }: SettingsLayoutContentProps) {
    return (
        <Shell
            className={className}
            action={headerRight ? <div className={styles.headerAction}>{headerRight}</div> : undefined}
            footer={footer}
        >
            {children}
        </Shell>
    );
}

export const SettingsLayout = Object.assign(SettingsLayoutRoot, {
    Sidebar,
    Content,
    Pane,
    Empty,
    Intro,
    Page,
    Section,
    Card,
    Block,
    Row,
    RowActions,
    ListActions,
    EmptyCard,
});

SettingsLayoutRoot.displayName = 'SettingsLayout';
Sidebar.displayName = 'SettingsLayout.Sidebar';
Content.displayName = 'SettingsLayout.Content';
Pane.displayName = 'SettingsLayout.Pane';
Empty.displayName = 'SettingsLayout.Empty';
Page.displayName = 'SettingsLayout.Page';
