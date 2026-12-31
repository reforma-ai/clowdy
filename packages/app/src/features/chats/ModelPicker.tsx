import { Button } from '@clowdy/components/Button';
import { For } from '@clowdy/components/For';
import { ListAction, ListBox, ListBoxItem, ListGroup, RowActionButton, RowControls } from '@clowdy/components/List';
import { OverlayTriggerStateContext, Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Show } from '@clowdy/components/Show';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/10';
import { Close } from '@clowdy/icons/12';
import { BoltBordered, BoltFilled, Check, Completed, Plus } from '@clowdy/icons/14';
import { History } from '@clowdy/icons/16';
import {
    type KeyboardEvent,
    type PointerEvent,
    type ReactNode,
    use,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { ProviderIcon } from '../settings/providers/ProviderIcon';
import { ComposerPill } from './ComposerPill';
import styles from './ModelPicker.module.css';
import {
    choiceForModel,
    legalEffort,
    levelLabel,
    type ModelChoice,
    mainModels,
    modelRow,
    moreModels,
    pickableModels,
    type RecentModel,
    readRemembered,
    writeRemembered,
} from './modelSelection';
import { ReasoningSlider } from './ReasoningSlider';

import type { AgentModel } from '@clowdy/protocol';
import type { AgentModelList } from '../../stores';

/** One provider the list offers: its id, its name (for the strip's tooltip and fallback label), and the models it lists (read when the popover first opens). */
export interface PickerProvider {
    id: string;
    name: string;
    list: AgentModelList;
}

export interface ModelPickerProps {
    /** What the picker holds. Without one there is nothing to show. */
    choice: ModelChoice | undefined;
    /** The providers the list offers, in order. More than one makes a strip of their marks above the list. */
    providers: readonly PickerProvider[];
    /** The person picked a model (with the level it starts on) or moved the slider (the same model and provider, another level). */
    onPick: (choice: ModelChoice) => void;
    /** Non-model choices offered in the same picker, such as a role inheriting its default. */
    alternatives?: {
        selected?: string;
        options: readonly { id: string; label: string; icon?: ReactNode }[];
        onPick: (id: string) => void;
    };
    label?: string;
    disabled?: boolean;
    allowFast?: boolean;
    /** Open the full list first, without adding any non-model options. */
    direct?: boolean;
    /** A constant label, such as an add action, instead of the currently held model. */
    triggerText?: string;
    onOpenChange?: (open: boolean) => void;
}

/** What the picker knows of the choice it holds, from the lists of the providers. */
interface Held {
    provider: PickerProvider | undefined;
    /** The provider's row for the model, when it lists it: Claude's hidden `default` is the row of the model it stands for. */
    model: AgentModel | undefined;
    /** The model's name, else its id as it was stored, else what stands in until there is one. */
    title: string;
    /** The levels the model offers: none, one (shown as text) or several (a slider). */
    levels: readonly string[];
    /** The level in force: the one chosen if the model offers it, else the model's own default. Nothing for a model with no levels. */
    level: string | undefined;
    /** The provider's list has not answered yet. */
    loading: boolean;
    /** There is no model: the agent runs on its own default. */
    defaulted: boolean;
}

function holdOf(choice: ModelChoice, providers: readonly PickerProvider[]): Held {
    const provider = providers.find(candidate => candidate.id === choice.engine);
    const answer = provider?.list.models;
    const model = answer && choice.model !== undefined ? modelRow(answer.models, choice.model) : undefined;
    const loading =
        provider !== undefined &&
        answer === undefined &&
        (provider.list.status === 'idle' || provider.list.status === 'loading');
    const level = model ? legalEffort(model, choice.effort) : undefined;
    const title = model?.name ?? choice.model ?? (loading ? 'Model' : (provider?.name ?? 'Model'));

    return {
        provider,
        model,
        title,
        levels: model?.efforts ?? [],
        level,
        loading,
        defaulted: choice.model === undefined && !loading,
    };
}

/** The key of a row: models of two providers may share an id (Claude Code's `default`, Cursor's `default`). */
const rowKey = (engine: string, model: string) => `${engine}:${model}`;

/** The rows a provider offers, once its list has been read. */
function rowsOf(provider: PickerProvider): AgentModel[] {
    const answer = provider.list.models;

    return answer?.state === 'ok' ? pickableModels(answer.models) : [];
}

/** What a provider says in the list instead of rows, or on top of stale ones: it is being read, or why it gives none. */
function noteOf(provider: PickerProvider): { busy: true } | { busy: false; text: string } | undefined {
    const { list, name } = provider;
    const answer = list.models;

    if (list.status === 'failed') return { busy: false, text: `The models could not be read. ${list.error}`.trim() };

    // An answer with no rows (the agent said why it cannot list, or listed nothing) does not stand in for a newer read under way: Retry on a slow agent must show it is working.
    if (!answer || (list.status === 'loading' && !(answer.state === 'ok' && answer.models.length > 0)))
        return { busy: true };

    if (answer.state !== 'ok') return { busy: false, text: answer.detail ?? `${name} cannot list its models` };

    return answer.models.length === 0 ? { busy: false, text: `${name} lists no models` } : undefined;
}

/** A row of the list: a model and the provider it is of. */
interface ModelEntry {
    provider: PickerProvider;
    model: AgentModel;
}

/** The id of the strip's first tab, the models picked last. It is not spelled like the id of any provider. */
const RECENT_TAB = '@recent';

/** The rows of the recent picks, the latest first: those of a provider the picker offers that still lists the model, once each (Claude's `default` and `opus` are one row). */
function recentEntries(recent: readonly RecentModel[], providers: readonly PickerProvider[]): ModelEntry[] {
    const seen = new Set<string>();

    return recent.flatMap(({ engine, model }) => {
        const provider = providers.find(candidate => candidate.id === engine);
        const answer = provider?.list.models;
        const row = provider && answer?.state === 'ok' ? modelRow(answer.models, model) : undefined;

        if (!provider || !row || seen.has(rowKey(provider.id, row.id))) return [];

        seen.add(rowKey(provider.id, row.id));

        return [{ provider, model: row }];
    });
}

/** What the recent tab says when it has no row to show: its providers are still being read, or do not list those models. */
function recentNoteOf(providers: readonly PickerProvider[]): ReturnType<typeof noteOf> {
    return providers.some(provider => noteOf(provider)?.busy)
        ? { busy: true }
        : { busy: false, text: m.desktop_conversation_recent_models_are_not_available() };
}

function Trigger({
    choice,
    providers,
    alternative,
    label,
    disabled,
    square,
    add,
}: {
    choice: ModelChoice;
    providers: readonly PickerProvider[];
    alternative?: string;
    label?: string;
    disabled?: boolean;
    square?: boolean;
    add?: boolean;
}) {
    const held = holdOf(choice, providers);
    const modelLabel = held.level ? `${held.title}, ${levelLabel(held.level)}` : held.title;

    return (
        <ComposerPill
            className={square ? undefined : styles.trigger}
            square={square}
            aria-label={label ? `${label}: ${alternative ?? modelLabel}` : `Model: ${alternative ?? modelLabel}`}
            isDisabled={disabled}
        >
            {add && <Plus aria-hidden="true" />}
            {!alternative && <ProviderIcon agentId={choice.engine} size={16} aria-hidden="true" />}
            <span className={styles.modelLabel}>
                <Text truncate>{alternative ?? held.title}</Text>
                {!alternative && (
                    <Show when={held.level}>{level => <span className={styles.level}>{levelLabel(level)}</span>}</Show>
                )}
            </span>
            <Show when={!alternative && held.loading}>
                <Spinner size="xs" />
            </Show>
        </ComposerPill>
    );
}

/** What lies outside the popover's own box and still belongs to it: a listbox (a press on a row). */
const OWN_LAYERS = '[role="listbox"]';

/**
 * The popover keeps the trigger's horizontal anchor while open so a new model's label changing width does not make it jump,
 * while still following vertical movement (such as the virtual keyboard closing) and viewport width changes. A press (or focus)
 * that lands in a list is the picker's own, not an outside press.
 */
function FrozenPopover({ children }: { children: ReactNode }) {
    const isOpen = use(OverlayTriggerStateContext)!.isOpen;
    const frozen = useRef<{ left: number; width: number; right: number; viewportWidth: number } | null>(null);
    const wasOpen = useRef(false);

    if (isOpen && !wasOpen.current) frozen.current = null;
    wasOpen.current = isOpen;

    useEffect(() => {
        if (!isOpen) frozen.current = null;
    }, [isOpen]);

    return (
        <Popover
            className={styles.popover}
            placement="top"
            spacing="none"
            width={320}
            aria-label={m.desktop_conversation_model_and_reasoning_effort()}
            shouldCloseOnInteractOutside={target => !target.closest(OWN_LAYERS)}
            getTargetRect={target => {
                const live = target.getBoundingClientRect();
                const viewportWidth = window.visualViewport?.width ?? window.innerWidth;

                if (!frozen.current || frozen.current.viewportWidth !== viewportWidth) {
                    frozen.current = { left: live.left, width: live.width, right: live.right, viewportWidth };
                }

                const { left, width, right } = frozen.current;
                const rect = {
                    x: left,
                    y: live.top,
                    left,
                    right,
                    width,
                    top: live.top,
                    bottom: live.bottom,
                    height: live.height,
                };

                return { ...rect, toJSON: () => rect };
            }}
        >
            {children}
        </Popover>
    );
}

function EffortFooter({
    choice,
    held,
    onLevel,
    onFast,
    disabled = false,
}: {
    choice: ModelChoice;
    held: Held;
    onLevel: (level: string) => void;
    onFast?: () => void;
    disabled?: boolean;
}) {
    // The stop under the pointer while the slider is dragged: the level picked there comes back as `held.level` a moment later.
    const [preview, setPreview] = useState<string>();
    const shownLevel = disabled ? undefined : (preview ?? held.level);
    const showFast = Boolean(!disabled && onFast && held.model?.supportsFast);
    const hasLevel = disabled || held.level !== undefined;
    const fastButton = showFast ? (
        <Button
            size="xs"
            variant="filling"
            color="secondary"
            className={styles.fastButton}
            aria-label={m.desktop_conversation_fast_mode()}
            iconOnly
            isPressed={choice.fast === true}
            tooltip={m.desktop_conversation_fast_mode_faster_responses_increased_usage()}
            onPress={onFast}
        >
            {choice.fast ? <BoltFilled aria-hidden="true" size={14} /> : <BoltBordered aria-hidden="true" size={14} />}
        </Button>
    ) : null;

    return (
        <Show when={hasLevel || showFast}>
            <div className={styles.reasoning} data-disabled={disabled || undefined}>
                {/* The level is named beside the heading, since a narrow composer drops it; a model with several has a slider to move along them. */}
                {hasLevel ? (
                    <>
                        <div className={styles.reasoningHead}>
                            <span className={styles.reasoningTitle}>
                                <Text variant="label" color="secondary">
                                    {m.desktop_conversation_reasoning_effort()}
                                </Text>
                                <Show when={shownLevel}>
                                    {level => (
                                        <Text variant="label" truncate>
                                            {levelLabel(level)}
                                        </Text>
                                    )}
                                </Show>
                            </span>
                            {fastButton}
                        </div>
                        {disabled ? (
                            <ReasoningSlider levels={['1', '2', '3', '4', '5']} value="3" onChange={onLevel} disabled />
                        ) : (
                            <Show when={held.levels.length > 1}>
                                <ReasoningSlider
                                    levels={held.levels}
                                    value={held.level}
                                    onChange={onLevel}
                                    onPreviewChange={setPreview}
                                />
                            </Show>
                        )}
                    </>
                ) : (
                    <div className={styles.reasoningHead}>
                        <Text variant="label" color="secondary">
                            {m.desktop_conversation_fast_mode()}
                        </Text>
                        {fastButton}
                    </div>
                )}
            </div>
        </Show>
    );
}

/** One tab of the strip: the recent models, or a provider. */
interface StripTab {
    id: string;
    name: string;
    icon: ReactNode;
}

interface StripProps {
    tabs: readonly StripTab[];
    /** The tab whose models the list shows. */
    value: string;
    onChange: (id: string) => void;
}

/**
 * The recent models and the providers the list offers, as tabs (marks, the recent ones first): one is selected and the list shows its models. A tab picks nothing, it only turns
 * the list to another provider. The arrows, Home and End move between the tabs (and select the one they land on: a tab shows a list, which
 * is cheap to show), and only the selected tab is in the tab order.
 */
function ProviderStrip({ tabs, value, onChange }: StripProps) {
    const strip = useRef<HTMLDivElement>(null);

    const onKeyDown = (event: KeyboardEvent) => {
        const last = tabs.length - 1;
        const index = tabs.findIndex(tab => tab.id === value);
        const next =
            event.key === 'ArrowRight'
                ? index >= last
                    ? 0
                    : index + 1
                : event.key === 'ArrowLeft'
                  ? index <= 0
                      ? last
                      : index - 1
                  : event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? last
                      : undefined;

        if (next === undefined) return;

        event.preventDefault();
        event.stopPropagation();
        onChange(tabs[next]!.id);
        strip.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
    };

    return (
        <Scrollable className={styles.stripScroll} horizontal vertical={false} scrollbar={false} edgeFade>
            <div
                ref={strip}
                className={styles.strip}
                role="tablist"
                aria-label={m.desktop_conversation_provider()}
                onKeyDown={onKeyDown}
            >
                <For each={tabs}>
                    {item => (
                        <Tooltip key={item.id} content={item.name} placement="bottom">
                            <button
                                type="button"
                                role="tab"
                                className={styles.tab}
                                aria-label={item.name}
                                aria-selected={item.id === value}
                                tabIndex={item.id === value ? 0 : -1}
                                data-tab={item.id}
                                onClick={() => onChange(item.id)}
                            >
                                {item.icon}
                            </button>
                        </Tooltip>
                    )}
                </For>
            </div>
        </Scrollable>
    );
}

/** The key of a choice of the picker's own (a delegation role's "Inherit orchestrator"), apart from the keys of models. */
const alternativeKey = (id: string) => `alternative:${id}`;

/**
 * A row is picked as the pointer lets go of it, before the popover can read the press as one outside it. The list selects on release too
 * (`shouldSelectOnPressUp`) but reports nothing when the row already selected is released, so the row's own release carries that pick; `ModelPanel`
 * lets the second report of one gesture pass. Only the primary button picks: a secondary press is the system's (a context menu), not the person's choice.
 */
const primary = (action: () => void) => (event: PointerEvent) => {
    if (event.button === 0) action();
};

interface ListProps {
    choice: ModelChoice;
    held: Held;
    providers: readonly PickerProvider[];
    /** The models the person picked last, the latest first: the strip's first tab, when there are several providers to turn between. */
    recent: readonly RecentModel[];
    explicitModelsOnly?: boolean;
    alternatives?: ModelPickerProps['alternatives'];
    onKeyDownCapture?: (event: KeyboardEvent) => void;
    onRemoveRecent: (provider: PickerProvider, model: AgentModel) => void;
    onPickModel: (provider: PickerProvider, model: AgentModel) => void;
    onPickDefault: (provider: PickerProvider) => void;
}

/**
 * The list pane: a head row (the title and, when there are several providers, their strip at its end), then the main models of the one the strip shows and a "Show all models"
 * button that reveals the rest, or what that provider says instead (it is being read, or why it gives no models). The strip's first
 * tab is the models picked last, across the providers; it opens first when the model in force is one of them.
 */
function ModelList({
    choice,
    held,
    providers,
    recent,
    onKeyDownCapture,
    onPickModel,
    onRemoveRecent,
    onPickDefault,
    alternatives,
    explicitModelsOnly,
}: ListProps) {
    const [viewed, setViewed] = useState<string>();
    const [initialMount, setInitialMount] = useState(true);
    const [expandedFor, setExpandedFor] = useState<string>();
    const revealRef = useRef<HTMLButtonElement>(null);

    const offered = recent.filter(item => providers.some(provider => provider.id === item.engine));
    const hasRecent = providers.length > 1 && offered.length > 0;
    const startOnRecent = offered.some(item => item.engine === choice.engine && item.model === choice.model);
    const recentView = hasRecent && (viewed === undefined ? startOnRecent : viewed === RECENT_TAB);
    // The provider whose list is shown: none on the recent tab.
    const shown = recentView
        ? undefined
        : (providers.find(provider => provider.id === viewed) ??
          providers.find(provider => provider.id === choice.engine) ??
          providers[0]);
    const rows = shown ? rowsOf(shown) : [];
    const selectedId = shown && held.provider?.id === shown.id ? held.model?.id : undefined;
    const recentRows = recentView ? recentEntries(offered, providers) : [];
    const main: ModelEntry[] = shown
        ? mainModels(rows, selectedId).map(model => ({ provider: shown, model }))
        : recentRows;
    const moreRows: ModelEntry[] = shown ? moreModels(rows, selectedId).map(model => ({ provider: shown, model })) : [];
    const note = recentView
        ? recentRows.length === 0
            ? recentNoteOf(providers.filter(provider => offered.some(item => item.engine === provider.id)))
            : undefined
        : shown
          ? noteOf(shown)
          : undefined;
    // A remembered model that is not currently listed must be clearable even while discovery is pending or other models are available.
    const missingChoice = choice.model !== undefined && held.model === undefined;
    // A role pool holds only explicit models, never a provider default.
    const defaultProvider =
        explicitModelsOnly || alternatives
            ? undefined
            : shown
              ? (shown.id === choice.engine && missingChoice) || (main.length === 0 && note && !note.busy)
                  ? shown
                  : undefined
              : recentView && missingChoice
                ? held.provider
                : undefined;
    const defaultSelected = defaultProvider && defaultProvider.id === choice.engine && !choice.model;
    const selected =
        held.provider && held.model && (recentView || held.provider.id === shown?.id)
            ? rowKey(held.provider.id, held.model.id)
            : defaultSelected
              ? 'default-provider'
              : undefined;
    const byKey = new Map(
        [...main, ...moreRows].map(entry => [rowKey(entry.provider.id, entry.model.id), entry] as const)
    );
    const tabs: StripTab[] = [
        ...(hasRecent
            ? [{ id: RECENT_TAB, name: m.desktop_conversation_recent_models(), icon: <History aria-hidden="true" /> }]
            : []),
        ...providers.map(provider => ({
            id: provider.id,
            name: provider.name,
            icon: <ProviderIcon agentId={provider.id} size={16} aria-hidden="true" />,
        })),
    ];
    const selectedKeys =
        alternatives?.selected !== undefined
            ? [alternativeKey(alternatives.selected)]
            : selected !== undefined && (byKey.has(selected) || selected === 'default-provider')
              ? [selected]
              : [];
    const expanded = shown !== undefined && expandedFor === shown.id;

    useLayoutEffect(() => {
        const button = revealRef.current;
        if (button?.hasAttribute('data-focus-visible')) button.scrollIntoView({ block: 'nearest' });
    }, [expanded]);

    const pickKey = (key: unknown) => {
        // Keep the currently viewed tab when a saved choice changes under this open list.
        setViewed(recentView ? RECENT_TAB : shown?.id);
        const alternative = alternatives?.options.find(option => key === alternativeKey(option.id));

        if (alternative) {
            alternatives?.onPick(alternative.id);

            return;
        }

        if (key === 'default-provider' && defaultProvider) {
            onPickDefault(defaultProvider);

            return;
        }

        const entry = typeof key === 'string' ? byKey.get(key) : undefined;

        if (entry) {
            onPickModel(entry.provider, entry.model);
        }
    };

    const renderRow = ({ provider, model }: ModelEntry) => {
        const key = rowKey(provider.id, model.id);

        return (
            <ListBoxItem
                key={key}
                id={key}
                data-model-id={model.id}
                data-engine={provider.id}
                text={model.name}
                icon={<ProviderIcon agentId={provider.id} size={16} aria-hidden="true" />}
                endAffix={
                    recentView ? (
                        <span className={styles.recentActions}>
                            {key === selected && (
                                <Check className={styles.recentCheck} data-show="item-rest" aria-hidden="true" />
                            )}
                            <RowControls className={styles.recentRemove} data-show="item-hover">
                                <RowActionButton
                                    icon={<Close />}
                                    label={`Remove ${model.name} from recent models`}
                                    tooltip={null}
                                    onPress={() => {
                                        setViewed(RECENT_TAB);
                                        onRemoveRecent(provider, model);
                                    }}
                                />
                            </RowControls>
                        </span>
                    ) : key === selected ? (
                        <Check aria-hidden="true" />
                    ) : undefined
                }
                onPointerUp={primary(() => pickKey(key))}
            />
        );
    };

    return (
        <div className={styles.models} onKeyDownCapture={onKeyDownCapture}>
            <div className={styles.listHead}>
                <Text className={styles.listTitle}>{m.desktop_conversation_select_model()}</Text>

                <Show when={providers.length > 1 && (recentView ? RECENT_TAB : shown?.id)}>
                    {current => (
                        <ProviderStrip
                            tabs={tabs}
                            value={current}
                            onChange={id => {
                                setInitialMount(false);
                                setExpandedFor(undefined);
                                setViewed(id);
                            }}
                        />
                    )}
                </Show>
            </div>

            <Scrollable className={styles.modelScroll}>
                {!shown && !recentView && (
                    <div className={styles.note}>
                        <Text className={styles.noteText}>{m.desktop_conversation_no_available_provider()}</Text>
                    </div>
                )}
                <Show when={main.length > 0 || defaultProvider !== undefined || Boolean(alternatives?.options.length)}>
                    {/* One list per provider: the rows of another provider would otherwise be matched to the key the old list had focused, and Tab would land on its last row. */}
                    <ListGroup className={styles.modelList}>
                        <ListBox
                            key={shown?.id ?? RECENT_TAB}
                            autoFocus={initialMount}
                            interactive={false}
                            aria-label={m.desktop_conversation_model()}
                            size="sm"
                            selectionMode="single"
                            disallowEmptySelection
                            shouldSelectOnPressUp
                            selectedKeys={selectedKeys}
                            onSelectionChange={keys => {
                                if (keys !== 'all') pickKey([...keys][0]);
                            }}
                        >
                            {alternatives?.options.map(option => (
                                <ListBoxItem
                                    key={alternativeKey(option.id)}
                                    id={alternativeKey(option.id)}
                                    data-alternative={option.id}
                                    text={option.label}
                                    icon={option.icon ?? <span className={styles.markSlot} aria-hidden="true" />}
                                    endAffix={
                                        option.id === alternatives.selected ? <Check aria-hidden="true" /> : undefined
                                    }
                                    onPointerUp={primary(() => pickKey(alternativeKey(option.id)))}
                                />
                            ))}
                            <For each={main}>{entry => renderRow(entry)}</For>
                            {expanded && <For each={moreRows}>{entry => renderRow(entry)}</For>}
                            {defaultProvider && (
                                <ListBoxItem
                                    id="default-provider"
                                    data-engine={defaultProvider.id}
                                    text={m.desktop_provider_default()}
                                    aria-label={
                                        recentView
                                            ? m.desktop_use_provider_default_name({ name: defaultProvider.name })
                                            : undefined
                                    }
                                    icon={<Completed size={16} aria-hidden="true" />}
                                    endAffix={
                                        choice.engine === defaultProvider.id && !choice.model ? (
                                            <Check aria-hidden="true" />
                                        ) : undefined
                                    }
                                    onPointerUp={primary(() => pickKey('default-provider'))}
                                />
                            )}
                        </ListBox>
                        {shown && moreRows.length > 0 && (
                            <ListAction
                                ref={revealRef}
                                aria-expanded={expanded}
                                onPress={() => setExpandedFor(expanded ? undefined : shown.id)}
                                data-model-reveal
                                className={styles.reveal}
                                text={
                                    expanded
                                        ? m.desktop_conversation_show_fewer_models()
                                        : m.desktop_conversation_show_all_models()
                                }
                                icon={
                                    <span className={styles.markSlot}>
                                        <ChevronDown
                                            className={styles.revealChevron}
                                            data-expanded={expanded || undefined}
                                            aria-hidden="true"
                                        />
                                    </span>
                                }
                            />
                        )}
                    </ListGroup>
                </Show>

                <Show when={note}>
                    {current => (
                        <div className={styles.note} data-provider={shown?.id}>
                            {current.busy ? (
                                <span className={styles.noteBusy}>
                                    <Spinner size="xs" />
                                    <Text className={styles.noteText}>
                                        {m.desktop_conversation_reading_the_models()}
                                    </Text>
                                </span>
                            ) : (
                                <>
                                    <Text className={styles.noteText}>{current.text}</Text>
                                    {shown && (
                                        <Button size="xs" variant="bordered" onPress={() => void shown.list.reload()}>
                                            {m.common_retry()}
                                        </Button>
                                    )}
                                </>
                            )}
                        </div>
                    )}
                </Show>
            </Scrollable>
        </div>
    );
}

interface PanelProps {
    choice: ModelChoice;
    providers: readonly PickerProvider[];
    onPick: (choice: ModelChoice) => void;
    alternatives?: ModelPickerProps['alternatives'];
    direct?: boolean;
    allowFast?: boolean;
}

/** The popover body: the model list (with provider tabs) over the reasoning and fast mode footer. */
function ModelPanel({ choice, providers, onPick, alternatives, direct: directList, allowFast }: PanelProps) {
    const overlay = use(OverlayTriggerStateContext)!;
    const explicitModelsOnly = directList || alternatives !== undefined;
    // A pick can arrive twice, from the press and from the selection it makes: the second is the same gesture.
    const settled = useRef(false);
    const held = holdOf(choice, providers);
    // The recent models as they were when the list was opened: a pick does not reshuffle them under the pointer.
    const [recent, setRecent] = useState(() => readRemembered().recent ?? []);

    // Opening the popover asks every list for its models: a list that has some is left alone, one that has none (not read yet, or the
    // last read failed or said the agent could not list them) is read again. Between openings only Retry reads, so nothing loops.
    useEffect(() => {
        for (const provider of providers) void provider.list.load();
    }, [providers]);

    const pickModel = (provider: PickerProvider, model: AgentModel) => {
        if (settled.current) return;

        settled.current = true;
        queueMicrotask(() => {
            settled.current = false;
        });

        if (provider.id !== choice.engine || model.id !== held.model?.id)
            onPick(choiceForModel(provider.id, model, choice.effort, readRemembered()));
    };

    const pickDefault = (provider: PickerProvider) => {
        if (settled.current) return;

        settled.current = true;
        queueMicrotask(() => {
            settled.current = false;
        });
        if (provider.id !== choice.engine || choice.model) onPick({ engine: provider.id });
    };

    const pickAlternative = (id: string) => {
        if (settled.current) return;

        settled.current = true;
        alternatives?.onPick(id);
        overlay.close();
    };

    const onListKeyDown = (event: KeyboardEvent) => {
        const target = event.target;
        const element = target && typeof (target as Element).closest === 'function' ? (target as Element) : null;

        if (!event.currentTarget.contains(event.target as Node)) return;

        const chosen = element?.closest<HTMLElement>('[role="option"][aria-selected="true"]') ?? null;
        const inForce = (event.key === 'Enter' || event.key === ' ') && chosen !== null;

        // A choice of the picker's own that is in force is picked again by its key, as a press does, and the picker closes.
        if (inForce && chosen.dataset.alternative !== undefined) {
            event.preventDefault();
            event.stopPropagation();
            pickAlternative(chosen.dataset.alternative);
        }
    };

    return (
        <>
            <ModelList
                choice={choice}
                held={held}
                providers={providers}
                recent={recent}
                explicitModelsOnly={explicitModelsOnly}
                alternatives={alternatives && { ...alternatives, onPick: pickAlternative }}
                onKeyDownCapture={onListKeyDown}
                onRemoveRecent={(provider, model) => {
                    const remembered = readRemembered();
                    const keep = (item: RecentModel) =>
                        item.engine !== provider.id ||
                        modelRow(provider.list.models?.models ?? [], item.model)?.id !== model.id;

                    writeRemembered({ ...remembered, recent: (remembered.recent ?? []).filter(keep) });
                    setRecent(current => current.filter(keep));
                }}
                onPickModel={pickModel}
                onPickDefault={pickDefault}
            />
            <EffortFooter
                choice={choice}
                held={held}
                disabled={alternatives?.selected !== undefined || (explicitModelsOnly && !choice.model)}
                onLevel={level => onPick({ ...choice, effort: level })}
                onFast={allowFast ? () => onPick({ ...choice, fast: !choice.fast }) : undefined}
            />
        </>
    );
}

/**
 * The model and reasoning picker of the composer: a pill with the provider's mark, the model and its level, that opens a popover with
 * the list of models (and provider strip) over the reasoning slider and fast mode toggle. Picking a row, or moving the slider, calls `onPick`;
 * the pill shows what `choice` says, so the caller decides what a pick does.
 */
export function ModelPicker({
    choice,
    providers,
    onPick,
    alternatives,
    label,
    disabled,
    direct,
    triggerText,
    onOpenChange,
    allowFast,
}: ModelPickerProps) {
    if (!choice) return null;

    return (
        <PopoverTrigger onOpenChange={onOpenChange}>
            <Trigger
                choice={choice}
                providers={providers}
                alternative={
                    triggerText ?? alternatives?.options.find(option => option.id === alternatives.selected)?.label
                }
                label={label}
                disabled={disabled}
                square={direct}
                add={triggerText !== undefined}
            />
            <FrozenPopover>
                <ModelPanel
                    choice={choice}
                    providers={providers}
                    onPick={onPick}
                    alternatives={alternatives}
                    direct={direct}
                    allowFast={allowFast}
                />
            </FrozenPopover>
        </PopoverTrigger>
    );
}
