import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleMotionContent } from '@clowdy/components/Collapsible';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { confirmDiscardChanges, openConfirmModal } from '@clowdy/components/modals';
import { PanelLoadingState } from '@clowdy/components/Panel';
import { Popover } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { CircleWarning, Layers, List, Message, More, Trash } from '@clowdy/icons/14';
import { writeClipboardText } from '@clowdy/lib/clipboard';
import { flattenAutomationSteps, formatAutomationYaml, MAX_AUTOMATION_STEPS } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import { taskOptions } from '../tasks/pickerOptions';
import styles from './Automations.module.css';
import { AutomationSwitch } from './AutomationsList';
import { removeAutomation, runAutomation } from './actions';
import { failureOf } from './automationsApi';
import { useAutomations } from './context';
import { AutomationDraft } from './draft';
import { hasEvents, useServices } from './eventServices';
import { FlowGraph, TRIGGERS_NODE } from './FlowGraph';
import { fieldId } from './fields';
import { addBeside, addLane, addLanes, addStep, moveStep, removeStep } from './flowEdit';
import { ChangeList, isLeftOff, NotVerified, TurnOnButton } from './NotVerified';
import { FailedState, HeadTitle, PageNote, SectionHead } from './parts';
import { SettingsForm } from './SettingsForm';
import { SideSheet } from './SideSheet';
import { StepForm } from './StepForm';
import { TriggerForm } from './TriggerForm';
import { nameOfChoice, useTaskChoices } from './taskChoices';
import { templateOf } from './templates';
import { changeWord, isStopped, issueText, problemText, stepTitle } from './text';
import { useHeldWhileTyping } from './useHeldWhileTyping';
import { readTemplatePlaces, useSpaceChoices } from './useSpaceChoices';

import type { AutomationChange, AutomationDocument } from '@clowdy/protocol';
import type { AutomationsFailure } from './automationsApi';
import type { FlowEdits } from './FlowGraph';
import type { TemplateAsks } from './templates';

/** A menu or a question gives the focus back after its closing, to a card that is gone by then. */
const FOCUS_DELAY_MS = 250;

/** One automation of the Space. */
export const AutomationPage = observer(function AutomationPage({ id }: { id: string }) {
    const { store, go } = useAutomations();
    useEffect(() => store.followAutomation(id), [store, id]);
    const { value: automation, failure } = store.details.get(id) ?? {};
    const [draft, setDraft] = useState(() => store.drafts.get(id));
    useEffect(() => {
        if (!automation) return;
        const own = store.draftOf(automation);
        own.follow(automation);
        setDraft(own);
    }, [store, automation]);

    if (!automation || !draft)
        return (
            <>
                <SectionHead onBack={() => go({ page: 'list' })} backLabel={m.automation_back_to_list()}>
                    <HeadTitle>{store.automation(id)?.name ?? m.automation_one()}</HeadTitle>
                </SectionHead>
                {failure ? (
                    <FailedState failure={failure} onRetry={() => void store.readAutomation(id)} />
                ) : (
                    <PanelLoadingState label={m.automation_loading_one()} />
                )}
            </>
        );

    return <Editor draft={draft} isAway={failure?.kind === 'away'} isGone={failure?.kind === 'no_access'} />;
});

/** A new automation, from a ready one. It is kept in Cloud when the person saves it, and is off until they turn it on. */
export const NewAutomationPage = observer(function NewAutomationPage({ template }: { template: string }) {
    const { store, go } = useAutomations();
    const key = `new:${template}`;
    const ready = templateOf(template);
    const hold = (document: AutomationDocument, asks?: TemplateAsks) => {
        const known = store.drafts.get(key);
        if (known) return known;
        const made = new AutomationDraft(store, document, undefined, asks);
        store.drafts.set(key, made);
        return made;
    };
    const [draft, setDraft] = useState(() => ('document' in ready ? hold(ready.document()) : store.drafts.get(key)));
    const [failure, setFailure] = useState<AutomationsFailure>();
    const isOpen = useRef(true);
    const fill = async () => {
        if (draft || 'document' in ready) return;
        setFailure(undefined);
        try {
            const places = await readTemplatePlaces(store);
            if (isOpen.current) setDraft(hold(ready.documentFor(places), ready.asks));
        } catch (error) {
            if (isOpen.current) setFailure(failureOf(error));
        }
    };
    useEffect(() => {
        isOpen.current = true;
        void fill();
        return () => {
            isOpen.current = false;
        };
        // The page is made anew for another ready automation.
    }, []);

    if (!draft)
        return (
            <>
                <SectionHead onBack={() => go({ page: 'list' })} backLabel={m.automation_back_to_list()}>
                    <HeadTitle>{ready.name()}</HeadTitle>
                </SectionHead>
                {failure ? (
                    <FailedState failure={failure} onRetry={() => void fill()} />
                ) : (
                    <PanelLoadingState label={m.automation_loading_one()} />
                )}
            </>
        );
    return (
        <Editor
            draft={draft}
            onSaved={id => {
                store.dropDraft(draft);
                // The person may have left while it was being saved.
                if (draft.isOnScreen) go({ page: 'automation', automationId: id });
            }}
        />
    );
});

const Editor = observer(function Editor({
    draft,
    isAway = false,
    isGone = false,
    onSaved,
}: {
    draft: AutomationDraft;
    isAway?: boolean;
    isGone?: boolean;
    onSaved?: (id: string) => void;
}) {
    const { store, go, openChat, isChatOpen } = useAutomations();
    const choices = useSpaceChoices(store);
    const [isStarting, setStarting] = useState(false);
    const [isPickingTask, setPickingTask] = useState(false);
    const runButton = useRef<HTMLButtonElement>(null);
    const { document, base, selection } = draft;
    const isReadOnly = !store.isAdmin;
    const steps = flattenAutomationSteps(document.flow);
    const step = selection?.on === 'step' ? steps.find(({ id }) => id === selection.stepId) : undefined;
    const services = useServices(store, hasEvents(document.triggers));
    const taskChoices = useTaskChoices(store, isPickingTask || document.triggers.some(({ type }) => type === 'task'));
    // Only tasks start it, so a start by hand is about one too.
    const needsTask = base?.triggers.every(({ type }) => type === 'task') ?? false;
    const isVerified = base ? base.version === base.verifiedVersion : true;
    const hasUnsaved = draft.isChanged && !isReadOnly;
    // The role was taken away, or the automation is gone, with work of the person still in the fields.
    const isStranded = draft.isTouched && (isReadOnly || isGone);
    useLeaveGuard(draft);

    const save = async () => {
        const saved = await draft.save();
        if (saved) {
            toast.success({ title: m.automation_saved() });
            onSaved?.(saved.id);
            return;
        }
        // The first thing to fix opens, as it may be far from what is on the screen.
        const [first] = draft.problems;
        if (first && !draft.failure && !draft.newer) openProblem(draft, first.path);
    };
    const cannotStart = !isVerified || (base !== undefined && isStopped(base));
    const brokenTrigger = base?.problem === 'trigger_broken' ? problemText(base) : undefined;
    const start = async (taskId?: string) => {
        if (!base) return;
        setStarting(true);
        const run = await runAutomation(store, base, taskId);
        setStarting(false);
        if (run) go({ page: 'run', runId: run.id });
    };
    const edits: FlowEdits = {
        room: MAX_AUTOMATION_STEPS - steps.length,
        onAdd: (place, kind) =>
            draft.add(kind === 'lanes' ? addLanes(document, place) : addStep(document, place, kind)),
        onAddLane: block => draft.add(addLane(document, block, 'agent')),
        onAddBeside: (path, kind) => draft.add(addBeside(document, path, kind)),
        onMove: (path, direction) => {
            const next = moveStep(document, path, direction);
            if (next) draft.change(next);
        },
        onRemove: path => {
            const removed = steps.find(item => item.path === path);
            const before = steps[steps.findIndex(item => item.path === path) - 1];
            const remove = () => {
                draft.removeStepAt(path, removeStep(draft.document, path));
                focusNode(before?.id ?? TRIGGERS_NODE);
            };
            const dependents = removed ? draft.dependents(removed.id) : 0;
            const isTold = steps.some(
                ({ step: each }) =>
                    'script' in each && typeof each.if_fails === 'object' && each.if_fails.tell === removed?.id
            );
            if (!removed || dependents === 0) return remove();
            openConfirmModal({
                title: m.automation_remove_title({ name: stepTitle(removed.step) }),
                message: isTold
                    ? `${m.automation_remove_message({ count: dependents })}. ${m.automation_remove_tells()}.`
                    : m.automation_remove_message({ count: dependents }),
                confirmLabel: m.automation_remove_step(),
                destructive: true,
                onConfirm: remove,
            });
        },
    };
    const changes = new Map<string, AutomationChange>(
        hasUnsaved || isVerified || !base || base.verifiedVersion === null
            ? []
            : base.changes.flatMap(change => (change.stepId ? [[change.stepId, change] as const] : []))
    );
    const sheetTitle =
        selection?.on === 'triggers' ? m.automation_starts() : step ? stepTitle(step.step) : m.automation_settings();

    return (
        <>
            <SectionHead onBack={() => go({ page: 'list' })} backLabel={m.automation_back_to_list()}>
                <HeadTitle>{document.name || m.automation_new()}</HeadTitle>
                <div className={styles.headActions}>
                    {base && store.isAdmin && !isChatOpen && (
                        <Button
                            size="sm"
                            variant="bordered"
                            className={styles.chatButton}
                            aria-label={m.automation_change_by_chat()}
                            onPress={() => openChat(base)}
                        >
                            <Message />
                            <span className={styles.chatButtonText}>{m.automation_change_by_chat()}</span>
                        </Button>
                    )}
                    <Button
                        size="sm"
                        variant="filled"
                        color="secondary"
                        className={styles.narrowButton}
                        onPress={() => draft.select({ on: 'settings' })}
                    >
                        {m.automation_settings()}
                    </Button>
                    {isStranded ? null : hasUnsaved ? (
                        <>
                            {base && (
                                <Button
                                    size="sm"
                                    variant="bordered"
                                    isDisabled={draft.isSaving}
                                    onPress={() => draft.reset()}
                                >
                                    {m.automation_discard()}
                                </Button>
                            )}
                            <Button
                                size="sm"
                                color="primary"
                                isPending={draft.isSaving}
                                isDisabled={draft.newer !== undefined}
                                disabledReason={m.automation_newer_version()}
                                onPress={() => void save()}
                            >
                                {base ? m.automation_save() : m.automation_create()}
                            </Button>
                        </>
                    ) : (
                        base && (
                            <>
                                <AutomationSwitch automation={base} />
                                <Button
                                    ref={runButton}
                                    size="sm"
                                    variant="filled"
                                    color={isVerified ? 'primary' : 'secondary'}
                                    isPending={isStarting}
                                    isDisabled={cannotStart}
                                    aria-haspopup={needsTask ? 'dialog' : undefined}
                                    disabledReason={
                                        isVerified ? m.automation_cannot_start() : m.automation_confirm_first()
                                    }
                                    onPress={() => (needsTask ? setPickingTask(true) : void start())}
                                >
                                    {m.automation_run()}
                                </Button>
                                {isPickingTask && (
                                    <PickerPopover
                                        anchor={runButton.current}
                                        placement="bottom end"
                                        options={taskOptions(
                                            taskChoices?.value?.tasks ?? [],
                                            taskChoices?.value?.statuses ?? []
                                        )}
                                        loading={!taskChoices?.value && !taskChoices?.failure}
                                        empty={
                                            !taskChoices?.value && taskChoices?.failure
                                                ? m.automation_conditions_failed()
                                                : undefined
                                        }
                                        aria-label={m.automation_run_choose_task()}
                                        placeholder={m.desktop_workspace_find_a_task()}
                                        onPick={taskId => void start(taskId)}
                                        onClose={() => setPickingTask(false)}
                                    />
                                )}
                            </>
                        )
                    )}
                    {base && (
                        <MenuTrigger>
                            <Button
                                size="sm"
                                variant="filling"
                                color="secondary"
                                iconOnly
                                aria-label={m.automation_actions({ name: base.name })}
                            >
                                <More />
                            </Button>
                            <Popover placement="bottom end">
                                <Menu
                                    aria-label={m.automation_actions({ name: base.name })}
                                    onAction={key => {
                                        if (key === 'task') setPickingTask(true);
                                        else if (key === 'runs') go({ page: 'runs', automationId: base.id });
                                        else removeAutomation(store, base, () => go({ page: 'list' }));
                                    }}
                                >
                                    {!needsTask && !cannotStart && !hasUnsaved && (
                                        <MenuItem id="task" icon={<Layers />}>
                                            {m.automation_run_with_task()}
                                        </MenuItem>
                                    )}
                                    <MenuItem id="runs" icon={<List />}>
                                        {m.automation_show_runs()}
                                    </MenuItem>
                                    {store.isAdmin && (
                                        <MenuItem id="delete" icon={<Trash />} isDanger>
                                            {m.automation_delete()}
                                        </MenuItem>
                                    )}
                                </Menu>
                            </Popover>
                        </MenuTrigger>
                    )}
                </div>
            </SectionHead>
            {isAway && <PageNote title={m.automation_cloud_away()} />}
            {isStranded ? (
                <StrandedEdits
                    draft={draft}
                    isGone={isGone}
                    onDiscard={() => {
                        if (base && !isGone) return draft.reset();
                        store.dropDraft(draft);
                        go({ page: 'list' });
                    }}
                />
            ) : (
                isGone && (
                    <PageNote color="warning" title={m.automation_gone()}>
                        {m.automation_gone_description()}
                    </PageNote>
                )
            )}
            {isStranded ? null : draft.newer ? (
                <NewerVersion draft={draft} />
            ) : draft.failure ? (
                <PageNote color="danger" role="alert" title={m.automation_save_failed()}>
                    {draft.failure.kind === 'away' ? m.automation_cloud_away() : draft.failure.message}
                </PageNote>
            ) : (
                base &&
                !isVerified && (
                    <NotVerified
                        automation={base}
                        hasUnsaved={hasUnsaved}
                        onSelect={stepId => draft.select({ on: 'step', stepId })}
                    />
                )
            )}
            {!isStranded && !draft.newer && draft.asks && <ToFillIn draft={draft} />}
            {/* Its parts are empty here, and nobody took them out. */}
            {base?.problem === 'unreadable' && !draft.newer && (
                <PageNote color="warning" title={m.automation_problem_unreadable()} />
            )}
            {/* One that has run is off because somebody wants it so. */}
            {base && !isStranded && !hasUnsaved && !base.lastRun && isLeftOff(base) && (
                <PageNote title={m.automation_is_off()} action={<TurnOnButton store={store} automation={base} />} />
            )}
            <div className={styles.body}>
                <div className={styles.main}>
                    <div className={styles.graph}>
                        <FlowGraph
                            document={document}
                            viewKey={base?.id ?? 'new'}
                            selected={
                                selection?.on === 'triggers'
                                    ? TRIGGERS_NODE
                                    : selection?.on === 'step'
                                      ? selection.stepId
                                      : undefined
                            }
                            onSelect={id =>
                                draft.select(id === TRIGGERS_NODE ? { on: 'triggers' } : { on: 'step', stepId: id })
                            }
                            edits={isReadOnly ? undefined : edits}
                            nameOf={nameOfChoice(taskChoices?.value)}
                            services={services}
                            viewOf={node => {
                                const problem = draft.problemsUnder(
                                    node.kind === 'triggers' ? 'triggers' : node.path
                                )[0];
                                const change = node.kind === 'step' ? changes.get(node.id) : undefined;
                                return {
                                    problem: problem
                                        ? issueText(problem)
                                        : node.kind === 'triggers'
                                          ? brokenTrigger
                                          : undefined,
                                    note: change && {
                                        text: changeWord(change),
                                        label: changeWord(change),
                                        color: 'warning',
                                    },
                                };
                            }}
                        />
                    </div>
                </div>
                <SideSheet
                    title={sheetTitle}
                    isOpen={selection !== null}
                    isPinned
                    isRest={selection === null || selection.on === 'settings'}
                    onClose={() => draft.select(null)}
                >
                    <Scrollable
                        key={selection?.on === 'step' ? selection.stepId : (selection?.on ?? 'settings')}
                        className={styles.scroll}
                        edgeFade
                    >
                        {isReadOnly && (
                            <Text as="p" variant="sm" color="secondary" className={styles.readOnly}>
                                {m.automation_only_admin_edits()}
                            </Text>
                        )}
                        {selection?.on === 'triggers' ? (
                            <TriggerForm
                                draft={draft}
                                folders={choices.folders}
                                isReadOnly={isReadOnly}
                                warning={brokenTrigger}
                            />
                        ) : step ? (
                            <StepForm
                                draft={draft}
                                path={step.path}
                                step={step.step}
                                choices={choices}
                                isReadOnly={isReadOnly}
                            />
                        ) : (
                            <SettingsForm draft={draft} choices={choices} isReadOnly={isReadOnly} />
                        )}
                    </Scrollable>
                </SideSheet>
            </div>
        </>
    );
});

/** The card takes the focus once the menu or the question that asked for it is away. */
function focusNode(id: string): void {
    setTimeout(() => {
        const node = document.querySelector<HTMLElement>(`[data-automations-page] [data-node="${CSS.escape(id)}"]`);
        if (!document.activeElement || document.activeElement === document.body) node?.focus({ preventScroll: true });
    }, FOCUS_DELAY_MS);
}

/** Edits nobody here can save any more: why, and a way to keep them. */
function StrandedEdits({
    draft,
    isGone,
    onDiscard,
}: {
    draft: AutomationDraft;
    isGone: boolean;
    onDiscard: () => void;
}) {
    const copy = () =>
        writeClipboardText(formatAutomationYaml(draft.document)).then(
            () => toast.success({ title: m.automation_edits_copied() }),
            () => toast.error({ title: m.automation_copy_failed() })
        );
    return (
        <section className={styles.bar} role="alert" aria-label={m.automation_stranded_title()}>
            <div className={styles.barHead}>
                <CircleWarning aria-hidden className={styles.barIcon} />
                <div className={styles.words}>
                    <Text variant="sm" weight="medium">
                        {m.automation_stranded_title()}
                    </Text>
                    <Text variant="sm" color="secondary">
                        {isGone ? m.automation_stranded_gone() : m.automation_stranded_role()}
                    </Text>
                </div>
                <div className={styles.barActions}>
                    <Button size="sm" variant="bordered" onPress={onDiscard}>
                        {m.automation_discard()}
                    </Button>
                    <Button size="sm" variant="filled" color="secondary" onPress={() => void copy()}>
                        {m.automation_copy_edits()}
                    </Button>
                </div>
            </div>
        </section>
    );
}

/** What a ready automation leaves to the person, each with the way to its field. It goes away as they fill it in, and never while they type. */
const ToFillIn = observer(function ToFillIn({ draft }: { draft: AutomationDraft }) {
    const { asks } = draft;
    const toFillIn = useHeldWhileTyping(draft.toFillIn);
    const tests = flattenAutomationSteps(draft.document.flow).find(({ id }) => id === asks?.testStep);
    return (
        <Collapsible as="Fragment" open={toFillIn.length > 0}>
            <CollapsibleMotionContent className={styles.still}>
                <PageNote title={m.automation_to_fill_in()}>
                    <div className={styles.toFillIn}>
                        {toFillIn.map(problem => (
                            <Button
                                key={problem.path}
                                size="sm"
                                variant="bordered"
                                onPress={() => {
                                    openProblem(draft, problem.path);
                                    focusField(problem.path);
                                }}
                            >
                                {tests && problem.path === `${tests.path}.run`
                                    ? m.automation_issue_test_command()
                                    : issueText(problem)}
                            </Button>
                        ))}
                    </div>
                </PageNote>
            </CollapsibleMotionContent>
        </Collapsible>
    );
});

/** The field takes the focus once its part of the document is open. On a phone a drawer brings it in. */
function focusField(path: string): void {
    setTimeout(() => {
        const field = document.getElementById(fieldId(path));
        field?.scrollIntoView({ block: 'nearest' });
        // A list may keep a hidden input of its own before its button.
        const control = field?.querySelector<HTMLElement>('textarea, button') ?? field?.querySelector('input');
        control?.focus({ preventScroll: true });
    }, FOCUS_DELAY_MS);
}

/** Opens the part of the document a problem is in. */
function openProblem(draft: AutomationDraft, path: string): void {
    const step = flattenAutomationSteps(draft.document.flow).findLast(
        item => path === item.path || path.startsWith(`${item.path}.`)
    );
    draft.select(
        step ? { on: 'step', stepId: step.id } : path.startsWith('triggers') ? { on: 'triggers' } : { on: 'settings' }
    );
}

/** Somebody saved first: what they changed, and the choice between theirs and the person's own. Nothing is written over unasked. */
const NewerVersion = observer(function NewerVersion({ draft }: { draft: AutomationDraft }) {
    const { store } = useAutomations();
    const { newer, base } = draft;
    const [changes, setChanges] = useState<AutomationChange[]>();
    const from = base?.version;
    const to = newer?.version;
    const id = base?.id;
    useEffect(() => {
        if (id === undefined || from === undefined || to === undefined) return;
        let isOpen = true;
        setChanges(undefined);
        void store.api.changes(id, from, to).then(
            next => isOpen && setChanges(next),
            () => undefined
        );
        return () => {
            isOpen = false;
        };
    }, [store, id, from, to]);
    if (!newer) return null;
    return (
        <section className={styles.bar} role="alert" aria-label={m.automation_newer_version()}>
            <div className={styles.barHead}>
                <CircleWarning aria-hidden className={styles.barIcon} />
                <div className={styles.words}>
                    <Text variant="sm" weight="medium">
                        {m.automation_newer_title({ name: newer.updatedBy.name })}
                    </Text>
                    <Text variant="sm" color="secondary">
                        {m.automation_newer_description()}
                    </Text>
                </div>
                <div className={styles.barActions}>
                    <Button size="sm" variant="bordered" onPress={() => draft.keepMine()}>
                        {m.automation_keep_mine()}
                    </Button>
                    <Button size="sm" color="primary" onPress={() => draft.takeNewer()}>
                        {m.automation_take_theirs()}
                    </Button>
                </div>
            </div>
            {changes && changes.length > 0 && (
                <Scrollable className={styles.barList} edgeFade>
                    <ChangeList changes={changes} document={newer.document} store={store} />
                </Scrollable>
            )}
        </section>
    );
});

/**
 * Leaving the page with changes asks, whichever way the person left it: a chat in the list, another Space or Back. The draft is kept until they answer, so going back
 * shows it as it was.
 */
function useLeaveGuard(draft: AutomationDraft): void {
    const { store, comeBack } = useAutomations();
    const latest = useRef(comeBack);
    useEffect(() => {
        latest.current = comeBack;
    });
    useEffect(() => {
        draft.isOnScreen = true;
        return () => {
            draft.isOnScreen = false;
            // React takes a page away and puts it back at once in development, and so does a page that moves in the window.
            setTimeout(async () => {
                // A save that is on its way may leave nothing to ask about.
                await draft.settled();
                if (draft.isOnScreen || !store.holds(draft)) return;
                if (!draft.isTouched) return store.dropDraft(draft);
                void confirmDiscardChanges().then(isDiscarded => {
                    if (isDiscarded) store.dropDraft(draft);
                    else latest.current();
                });
            });
        };
    }, [store, draft]);
}
