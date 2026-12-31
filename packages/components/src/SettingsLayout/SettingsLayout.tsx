import * as m from '@clowdy/i18n/messages';
import { ChevronLeft } from '@clowdy/icons/16';
import { cn } from '@clowdy/lib';
import { useBackSteps } from '@clowdy/lib/backLayers';
import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { observer } from 'mobx-react-lite';
import { AnimatePresence, motion, useIsPresent, usePresenceData, useReducedMotion } from 'motion/react';
import { createContext, type RefObject, use, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { Box } from '../Box';
import { Breadcrumb } from '../Breadcrumb';
import { Button } from '../Button';
import { For } from '../For';
import { SearchInput } from '../Input';
import { ListBox, ListBoxHeader, ListBoxItem, ListBoxSection } from '../List';
import { PanelLoadingState } from '../Panel/PanelStates';
import { Scrollable } from '../Scrollable';
import { Show } from '../Show';
import { useBoxWidth } from '../SplitView/useBoxWidth';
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

export interface SettingsSearchResult {
    id: string;
    label: string;
    subtitle: string;
    pageId: string;
    icon?: ReactNode;
    /** Optional `searchId` of a `SettingsLayout.Section` or `SettingsLayout.Row` to scroll to and highlight. */
    targetId?: string;
    /** Optional sub-pane stack to open along with `pageId`. */
    stack?: readonly SettingsStackItem[];
}

interface SettingsJumpTarget {
    pageId: string;
    targetId: string;
    paneId?: string;
    label?: string;
    token: number;
}

interface SettingsLayoutContextValue {
    items: readonly SettingsNavItem[];
    edgeFade: ScrollableProps['edgeFade'];
    selectedId: string;
    compact: boolean;
    pageShown: boolean;
    showPage: (shown: boolean) => void;
    select: (id: string) => void;
    stack: readonly SettingsStackItem[];
    isControlledStack: boolean;
    push: (item: SettingsStackItem) => void;
    rename: (id: string, label: string) => void;
    pop: () => void;
    /** One step out: of the nested view, or of the page to the list on a compact screen. */
    goUp: () => void;
    reset: () => void;
    jumpTarget: SettingsJumpTarget | null;
    jumpTo: (target: { pageId: string; targetId?: string; paneId?: string; label?: string }) => void;
    isJumpConsumed: (token: number) => boolean;
    markJumpConsumed: (token: number) => void;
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
    /** On compact screens, show the selected page instead of the list. Both remain mounted. */
    pageShown?: boolean;
    onPageShownChange?: (shown: boolean) => void;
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
    pageShown: pageShownProp,
    onPageShownChange,
    className,
    children,
}: SettingsLayoutProps) {
    const compactScreen = useCompactScreen();
    const [boxRef, width] = useBoxWidth();
    const compact = compactScreen || (width > 0 && width < 760);
    const [ownPageShown, setOwnPageShown] = useState(false);
    const pageShown = pageShownProp ?? ownPageShown;
    const showPage = (shown: boolean) => {
        if (pageShownProp === undefined) setOwnPageShown(shown);
        onPageShownChange?.(shown);
    };
    const [ownSelectedId, setOwnSelectedId] = useState(defaultSelected ?? items[0]?.id ?? '');
    const [ownStack, setOwnStack] = useState<readonly SettingsStackItem[]>(() =>
        defaultStack ? [...defaultStack] : []
    );
    const selectedId = selectedIdProp ?? ownSelectedId;
    const stack = stackProp ?? ownStack;
    // The stack as the last change left it, so two changes in one turn (a push, then a rename of what was pushed) build on each other whoever holds the stack.
    const latestStack = useRef(stack);
    const [jumpTarget, setJumpTarget] = useState<SettingsJumpTarget | null>(null);
    const jumpTokenRef = useRef(0);
    const consumedJumpTokenRef = useRef(0);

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
        showPage(true);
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

    const goUp = () => (stack.length > 0 ? pop() : showPage(false));

    useBackSteps(compact ? (pageShown ? stack.length + 1 : 0) : stack.length, goUp);

    const jumpTo = ({
        pageId,
        targetId,
        paneId,
        label,
    }: {
        pageId: string;
        targetId?: string;
        paneId?: string;
        label?: string;
    }) => {
        if (!targetId) {
            setJumpTarget(null);
            return;
        }

        jumpTokenRef.current += 1;
        setJumpTarget({ pageId, targetId, paneId, label, token: jumpTokenRef.current });
    };

    const isJumpConsumed = useCallback((token: number) => token <= consumedJumpTokenRef.current, []);
    const markJumpConsumed = useCallback((token: number) => {
        if (token > consumedJumpTokenRef.current) {
            consumedJumpTokenRef.current = token;
        }
    }, []);

    return (
        <SettingsLayoutContext
            value={{
                items,
                edgeFade,
                selectedId,
                compact,
                pageShown,
                showPage,
                select,
                stack,
                isControlledStack: stackProp !== undefined,
                push: item => changeStack(current => [...current, item]),
                rename: (id, label) => {
                    if (latestStack.current.some(item => item.id === id && item.label !== label)) {
                        changeStack(current =>
                            current.map(item => (item.id === id && item.label !== label ? { ...item, label } : item))
                        );
                    }
                },
                pop,
                goUp,
                reset,
                jumpTarget,
                jumpTo,
                isJumpConsumed,
                markJumpConsumed,
            }}
        >
            <div
                ref={boxRef}
                className={cn(styles.root, className)}
                data-compact={compact || undefined}
                data-narrow={(width >= 760 && width < 900) || undefined}
            >
                {children}
            </div>
        </SettingsLayoutContext>
    );
}

export interface SettingsLayoutSidebarSearch {
    query: string;
    onQueryChange: (query: string) => void;
    results: readonly SettingsSearchResult[];
    placeholder?: string;
    emptyLabel?: string;
    /** Overrides default section/stack selection when a result is chosen (for host-controlled routers like `UiStore`). */
    onSelectResult?: (result: SettingsSearchResult) => void;
}

export interface SettingsLayoutSidebarProps {
    title?: string;
    className?: string;
    'aria-label'?: string;
    footer?: ReactNode;
    search?: SettingsLayoutSidebarSearch;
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
    search,
}: SettingsLayoutSidebarProps) {
    const { items, selectedId, select, isControlledStack, push, reset, jumpTo, compact, pageShown, showPage } =
        useSettingsLayout();
    const sidebarRef = useRef<HTMLDivElement>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const searchListRef = useRef<HTMLDivElement>(null);
    const sidebarBodyRef = useRef<HTMLDivElement>(null);
    const trimmedQuery = search?.query.trim() ?? '';
    const isSearching = Boolean(search && trimmedQuery.length > 0);

    useEffect(() => {
        if (sidebarBodyRef.current) {
            sidebarBodyRef.current.scrollTop = 0;
        }
    }, [trimmedQuery]);

    // Handle Escape natively on the sidebar element so it stops propagation before Modal's native overlay listener closes the dialog.
    useEffect(() => {
        const sidebar = sidebarRef.current;

        if (!sidebar || !search) {
            return;
        }

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') {
                return;
            }

            if (event.isComposing) {
                // Keep IME cancellation inside the sidebar without letting Modal's overlay listener close the dialog.
                event.stopPropagation();
                return;
            }

            if (!search.query) {
                return;
            }

            const target = event.target as Node | null;
            const inSearchInput = target === searchInputRef.current;
            const inSearchList = Boolean(target && searchListRef.current?.contains(target));

            if (!inSearchInput && !inSearchList) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();
            search.onQueryChange('');

            if (inSearchList) {
                searchInputRef.current?.focus();
            }
        };

        sidebar.addEventListener('keydown', onKeyDown);
        return () => sidebar.removeEventListener('keydown', onKeyDown);
    }, [search]);

    const activateResult = (result: SettingsSearchResult) => {
        showPage(true);
        jumpTo({
            pageId: result.pageId,
            targetId: result.targetId,
            paneId: result.stack?.at(-1)?.id,
            label: result.label,
        });

        if (search?.onSelectResult) {
            if (!result.stack?.length && !isControlledStack) {
                reset();
            }
            search.onSelectResult(result);
            return;
        }

        select(result.pageId);

        if (result.stack && result.stack.length > 0) {
            reset();
            for (const item of result.stack) {
                push(item);
            }
        }
    };

    return (
        <div
            ref={sidebarRef}
            className={cn(styles.sidebar, className)}
            hidden={compact && pageShown}
            inert={compact && pageShown}
        >
            <Show when={title || search}>
                <div className={styles.sidebarHeader}>
                    <Show when={title}>
                        <Text variant="sm" color="secondary" className={styles.sidebarTitle}>
                            {title}
                        </Text>
                    </Show>
                    {search && (
                        <SearchInput
                            inputRef={searchInputRef}
                            className={styles.sidebarSearch}
                            size="sm"
                            aria-label={search.placeholder ?? m.desktop_settings_copy_search()}
                            placeholder={search.placeholder ?? m.desktop_settings_copy_search()}
                            value={search.query}
                            onChange={search.onQueryChange}
                            onKeyDown={event => {
                                if (event.nativeEvent.isComposing) {
                                    return;
                                }

                                if (event.key === 'ArrowDown' && isSearching && search.results.length > 0) {
                                    event.preventDefault();
                                    searchListRef.current?.querySelector<HTMLElement>('[role="option"]')?.focus();
                                    return;
                                }

                                if (event.key === 'Enter' && isSearching && search.results.length > 0) {
                                    event.preventDefault();
                                    activateResult(search.results[0]!);
                                }
                            }}
                        />
                    )}
                </div>
            </Show>
            <div ref={sidebarBodyRef} className={styles.sidebarBody}>
                {isSearching && search ? (
                    search.results.length > 0 ? (
                        <ListBox
                            ref={searchListRef}
                            aria-label={m.desktop_settings_copy_search()}
                            size="md"
                            selectionMode="none"
                        >
                            <For each={search.results}>
                                {result => (
                                    <ListBoxItem
                                        key={result.id}
                                        id={result.id}
                                        icon={result.icon}
                                        description={result.subtitle}
                                        stacked
                                        data-align="center"
                                        className={styles.searchResultItem}
                                        textValue={`${result.label} ${result.subtitle}`}
                                        onAction={() => activateResult(result)}
                                    >
                                        <Text slot="label" className={styles.searchResultLabel}>
                                            {result.label}
                                        </Text>
                                    </ListBoxItem>
                                )}
                            </For>
                        </ListBox>
                    ) : (
                        <div className={styles.sidebarEmpty} role="status" aria-live="polite">
                            <Text variant="sm" color="secondary">
                                {search.emptyLabel ?? m.common_no_matches()}
                            </Text>
                        </div>
                    )
                ) : (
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
                                        onPress={() => {
                                            jumpTo({ pageId: item.id });
                                            select(item.id);
                                        }}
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
                )}
            </div>
            <Show when={footer}>
                <div className={styles.sidebarFooter}>{footer}</div>
            </Show>
        </div>
    );
});

function Title() {
    const { items, selectedId, stack, goUp, reset, compact } = useSettingsLayout();
    const rootLabel = items.find(item => item.id === selectedId)?.label ?? '';

    if (compact) {
        return (
            <div className={styles.compactTitle}>
                <Button
                    variant="filling"
                    size="sm"
                    iconOnly
                    className={styles.back}
                    aria-label={m.desktop_settings_copy_back()}
                    onPress={goUp}
                >
                    <ChevronLeft />
                </Button>
                <Text variant="heading-3" className={styles.title}>
                    {stack.at(-1)?.label ?? rootLabel}
                </Text>
            </div>
        );
    }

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

const SEARCH_HIGHLIGHT_DURATION_MS = 1600;
const SEARCH_OBSERVER_TIMEOUT_MS = 5000;

function escapeAttrValue(value: string): string {
    return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(value)
        : value.replace(/["\\]/g, '\\$&');
}

function useSettingsJumpScroll(
    containerRef: RefObject<HTMLDivElement | null>,
    active: boolean,
    targetId: string | undefined,
    token: number | undefined,
    reducedMotion: boolean | null
) {
    const { isJumpConsumed, markJumpConsumed } = useSettingsLayout();

    useEffect(() => {
        const container = containerRef.current;

        if (!active || !targetId || !token || !container || isJumpConsumed(token)) {
            return;
        }

        let highlightTimer: number | undefined;
        let fallbackTimer: number | undefined;
        let highlighted: HTMLElement | null = null;
        let cancelled = false;
        const selector = `[data-settings-search-id="${escapeAttrValue(targetId)}"]`;

        const apply = (target: HTMLElement) => {
            if (cancelled) {
                return;
            }

            markJumpConsumed(token);

            const containerRect = container.getBoundingClientRect();
            const targetRect = target.getBoundingClientRect();

            if (typeof container.scrollTo === 'function' && containerRect.height > 0) {
                const top = Math.max(
                    0,
                    container.scrollTop +
                        (targetRect.top - containerRect.top) -
                        (containerRect.height - targetRect.height) / 2
                );

                container.scrollTo({ top, behavior: reducedMotion ? 'auto' : 'smooth' });
            } else if (typeof target.scrollIntoView === 'function') {
                target.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
            }

            highlighted = target;
            target.removeAttribute('data-settings-search-highlight');
            void target.offsetWidth;
            target.setAttribute('data-settings-search-highlight', '');
            highlightTimer = window.setTimeout(() => {
                target.removeAttribute('data-settings-search-highlight');
            }, SEARCH_HIGHLIGHT_DURATION_MS);
        };

        const immediate = container.querySelector<HTMLElement>(selector);

        if (immediate) {
            const frame = requestAnimationFrame(() => apply(immediate));

            return () => {
                cancelled = true;
                cancelAnimationFrame(frame);
                if (highlightTimer !== undefined) {
                    window.clearTimeout(highlightTimer);
                }
                highlighted?.removeAttribute('data-settings-search-highlight');
            };
        }

        // Async sections (such as daemon-loaded Providers, Skills, MCPs) may mount shortly after switching pages.
        const observer = new MutationObserver(() => {
            const found = container.querySelector<HTMLElement>(selector);

            if (found) {
                observer.disconnect();
                apply(found);
            }
        });

        observer.observe(container, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-settings-search-id'],
        });
        fallbackTimer = window.setTimeout(() => observer.disconnect(), SEARCH_OBSERVER_TIMEOUT_MS);

        return () => {
            cancelled = true;
            observer.disconnect();
            if (fallbackTimer !== undefined) {
                window.clearTimeout(fallbackTimer);
            }
            if (highlightTimer !== undefined) {
                window.clearTimeout(highlightTimer);
            }
            highlighted?.removeAttribute('data-settings-search-highlight');
        };
    }, [active, containerRef, isJumpConsumed, markJumpConsumed, reducedMotion, targetId, token]);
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
    const { selectedId, jumpTarget } = useSettingsLayout();
    const containerRef = useRef<HTMLDivElement>(null);
    const isJumpTarget = isPresent && !covered && jumpTarget?.pageId === selectedId && jumpTarget.paneId === paneKey;

    useSettingsJumpScroll(containerRef, Boolean(isJumpTarget), jumpTarget?.targetId, jumpTarget?.token, reducedMotion);

    return (
        <MotionScrollable
            containerRef={containerRef}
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
    sectionId,
    edgeFade,
    covered,
    reducedMotion,
    initialDirection,
    children,
}: {
    sectionId: string;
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
    const { jumpTarget } = useSettingsLayout();
    const containerRef = useRef<HTMLDivElement>(null);
    const isJumpTarget = isPresent && !covered && jumpTarget?.pageId === sectionId && !jumpTarget.paneId;

    useSettingsJumpScroll(containerRef, Boolean(isJumpTarget), jumpTarget?.targetId, jumpTarget?.token, reducedMotion);

    useEffect(() => {
        wasCovered.current = covered;
    }, [covered]);

    return (
        <SettingsSectionContext value={{ isPresent, direction: exitInput.direction }}>
            <MotionScrollable
                containerRef={containerRef}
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
    const { items, selectedId, stack, edgeFade, jumpTarget, compact, pageShown } = useSettingsLayout();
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
                <div
                    className={cn(styles.content, className)}
                    hidden={compact && !pageShown}
                    inert={compact && !pageShown}
                >
                    <div className={styles.visuallyHidden} role="status" aria-live="polite">
                        {jumpTarget?.label ?? ''}
                    </div>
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
                                sectionId={selectedId}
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
        // On a compact screen it is as large as the text of the rows under it.
        <Text
            variant={layout?.compact ? 'sm' : undefined}
            color="secondary"
            className={cn(styles.descriptionText, className)}
        >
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
        <div className={styles.page}>
            {description && <Intro>{description}</Intro>}
            {children}
        </div>
    );
}

/** Centers in a page body or in the section that is waiting for data. */
function Loading({ label }: { label?: string }) {
    return <PanelLoadingState label={label} className={styles.loading} />;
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
    Loading,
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
Loading.displayName = 'SettingsLayout.Loading';
Page.displayName = 'SettingsLayout.Page';
