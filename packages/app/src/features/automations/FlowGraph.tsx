import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import {
    ArrowDown,
    ArrowLeft,
    ArrowRight,
    ArrowUp,
    CircleWarning,
    Columns,
    Message,
    More,
    Oclock,
    Plus,
    Terminal,
    Trash,
} from '@clowdy/icons/14';
import { type AutomationDocument, isAgentStep } from '@clowdy/protocol';
import { useMemo } from 'react';

import { GraphCard, GraphView } from '../../shared/graph/GraphView';
import { titleWhenCut } from '../../shared/titleWhenCut';
import styles from './Automations.module.css';
import { canAddBeside, type MoveDirection, moveStep } from './flowEdit';
import { EDIT_LAYOUT, type FlowNode, flowNodes, READ_LAYOUT, TRIGGERS_NODE } from './flowNodes';
import { stepTitle, titleOfId, triggersText } from './text';

import type { TextColor } from '@clowdy/components/Text';
import type { AutomationStep, IntegrationsList } from '@clowdy/protocol';
import type { CSSProperties, ReactNode } from 'react';
import type { ItemPlace, StepKind } from './flowEdit';
import type { NameOf } from './text';

export interface FlowEdits {
    onAdd: (place: ItemPlace, kind: StepKind | 'lanes') => void;
    onAddLane: (block: string) => void;
    onAddBeside: (path: string, kind: StepKind) => void;
    onMove: (path: string, direction: MoveDirection) => void;
    onRemove: (path: string) => void;
    /** How many more steps the document may have. */
    room: number;
}

/** What a card says under its name, in place of whose chat it is. */
export interface CardNote {
    text: ReactNode;
    /** The same in words, for the name of the card. */
    label: string;
    color?: TextColor;
}

export interface CardView {
    icon?: ReactNode;
    note?: CardNote;
    /** Something is wrong with it, in words. */
    problem?: string;
}

/** Whose thread an agent is, or whose chat it goes on in. */
function relationOf(step: AutomationStep, titles: ReadonlyMap<string, string>): string {
    if (!isAgentStep(step)) return step.run.trim().split('\n')[0] || m.automation_script();
    const name = (id: string) => titles.get(id) ?? titleOfId(id);
    if (step.thread_of) return m.automation_thread_of({ name: name(step.thread_of) });
    if (step.continue) return m.automation_continues({ name: name(step.continue) });
    return step.role ?? m.automation_agent();
}

/** The steps of an automation or of its run, from what starts it down, with lanes side by side. */
export function FlowGraph({
    document,
    viewKey,
    selected,
    onSelect,
    viewOf,
    edits,
    nameOf,
    services,
    heading,
    actions,
}: {
    document: AutomationDocument;
    viewKey: string;
    /** The ID of a step, or `TRIGGERS_NODE`. */
    selected: string | undefined;
    onSelect: (id: string) => void;
    viewOf: (node: Extract<FlowNode, { kind: 'step' | 'triggers' }>) => CardView;
    /** With it every line has a plus, and every card a menu. */
    edits?: FlowEdits;
    /** The words for what the conditions of a start name. */
    nameOf?: NameOf;
    services?: IntegrationsList;
    heading?: ReactNode;
    actions?: ReactNode;
}) {
    const isEditable = edits !== undefined;
    const nodes = useMemo(() => flowNodes(document, isEditable), [document, isEditable]);
    const titles = useMemo(
        () => new Map(nodes.flatMap(node => (node.kind === 'step' ? [[node.id, stepTitle(node.step)] as const] : []))),
        [nodes]
    );

    const card = (node: Extract<FlowNode, { kind: 'step' | 'triggers' }>, style: CSSProperties) => {
        const { icon, note, problem } = viewOf(node);
        const title = node.kind === 'triggers' ? m.automation_starts() : titles.get(node.id)!;
        const own =
            node.kind === 'triggers'
                ? triggersText(document.triggers, nameOf, services)
                : relationOf(node.step, titles);
        const Kind = node.kind === 'triggers' ? Oclock : isAgentStep(node.step) ? Message : Terminal;
        return (
            <GraphCard
                key={node.id}
                style={style}
                isSelected={node.id === selected}
                data-node={node.id}
                data-problem={problem ? true : undefined}
                aria-pressed={node.id === selected}
                aria-label={[title, own, note?.label, problem].filter(Boolean).join(', ')}
                onClick={event => {
                    onSelect(node.id);
                    // Pressed with the keyboard: on to what has opened, past the rest of the cards.
                    const page = event.currentTarget.closest('[data-automations-page]');
                    if (event.detail === 0)
                        requestAnimationFrame(() => page?.querySelector<HTMLElement>('[data-side-sheet]')?.focus());
                }}
                after={
                    edits &&
                    node.kind === 'step' && (
                        <StepMenu document={document} path={node.path} title={title} edits={edits} />
                    )
                }
            >
                <span className={styles.cardIcon}>{icon ?? <Kind aria-hidden />}</span>
                <span className={styles.words}>
                    <Text variant="sm" weight="medium" truncate onPointerEnter={titleWhenCut(title)}>
                        {title}
                    </Text>
                    <Text
                        variant="xs"
                        color={note?.color ?? 'secondary'}
                        truncate
                        onPointerEnter={titleWhenCut(typeof note?.text === 'string' ? note.text : own)}
                    >
                        {note?.text ?? own}
                    </Text>
                </span>
                {problem && (
                    <span className={styles.cardProblem} title={problem}>
                        <CircleWarning aria-hidden />
                    </span>
                )}
            </GraphCard>
        );
    };

    return (
        <GraphView
            nodes={nodes}
            label={m.automation_graph()}
            viewKey={viewKey}
            selected={selected}
            vertical
            layout={isEditable ? EDIT_LAYOUT : READ_LAYOUT}
            heading={heading}
            actions={actions}
            renderNode={(node, style) =>
                node.kind === 'joint'
                    ? null
                    : node.kind === 'add'
                      ? edits && <AddMenu key={node.id} style={style} node={node} edits={edits} />
                      : card(node, style)
            }
        />
    );
}

/** The plus on a line: what to put in this place. */
function AddMenu({
    node: { place, block },
    style,
    edits,
}: {
    node: Extract<FlowNode, { kind: 'add' }>;
    style: CSSProperties;
    edits: FlowEdits;
}) {
    return (
        <div className={styles.add} style={style}>
            <MenuTrigger>
                <Button
                    size="xs"
                    variant="bordered"
                    color="secondary"
                    iconOnly
                    rounded
                    className={styles.addButton}
                    aria-label={m.automation_add_here()}
                    tooltip={m.automation_add_here()}
                    isDisabled={edits.room < 1}
                    disabledReason={edits.room < 1 ? m.automation_issue_too_many_steps() : undefined}
                >
                    <Plus />
                </Button>
                <Popover placement="bottom">
                    <Menu
                        aria-label={m.automation_add_here()}
                        // Two lanes begin with an agent in each.
                        disabledKeys={edits.room < 2 ? ['lanes'] : []}
                        onAction={key => {
                            if (key === 'lane') edits.onAddLane(block!);
                            else edits.onAdd(place, key as StepKind | 'lanes');
                        }}
                    >
                        <MenuItem id="agent" icon={<Message />}>
                            {m.automation_agent()}
                        </MenuItem>
                        <MenuItem id="script" icon={<Terminal />}>
                            {m.automation_script()}
                        </MenuItem>
                        <MenuItem id="lanes" icon={<Columns />}>
                            {m.automation_add_lanes()}
                        </MenuItem>
                        {block !== undefined && (
                            <MenuItem id="lane" icon={<Plus />}>
                                {m.automation_add_lane()}
                            </MenuItem>
                        )}
                    </Menu>
                </Popover>
            </MenuTrigger>
        </div>
    );
}

const MOVES: readonly { id: MoveDirection; icon: ReactNode; label: () => string }[] = [
    { id: 'up', icon: <ArrowUp />, label: m.automation_move_up },
    { id: 'down', icon: <ArrowDown />, label: m.automation_move_down },
    { id: 'left', icon: <ArrowLeft />, label: m.automation_move_left },
    { id: 'right', icon: <ArrowRight />, label: m.automation_move_right },
];

function StepMenu({
    document,
    path,
    title,
    edits,
}: {
    document: AutomationDocument;
    path: string;
    title: string;
    edits: FlowEdits;
}) {
    const moves = MOVES.filter(({ id }) => moveStep(document, path, id) !== undefined);
    const canAdd = edits.room > 0 && canAddBeside(document, path);
    const isOnly = document.flow.length === 1 && !('parallel' in document.flow[0]!);
    return (
        <MenuTrigger>
            <Button
                size="xs"
                variant="filling"
                color="secondary"
                iconOnly
                aria-label={m.automation_step_actions({ name: title })}
            >
                <More />
            </Button>
            <Popover placement="bottom end">
                <Menu
                    aria-label={m.automation_step_actions({ name: title })}
                    disabledKeys={isOnly ? ['remove'] : []}
                    onAction={key => {
                        if (key === 'remove') edits.onRemove(path);
                        else if (key === 'beside:agent' || key === 'beside:script')
                            edits.onAddBeside(path, key === 'beside:agent' ? 'agent' : 'script');
                        else edits.onMove(path, key as MoveDirection);
                    }}
                >
                    {canAdd && (
                        <MenuItem id="beside:agent" icon={<Message />}>
                            {m.automation_add_agent_beside()}
                        </MenuItem>
                    )}
                    {canAdd && (
                        <MenuItem id="beside:script" icon={<Terminal />}>
                            {m.automation_add_script_beside()}
                        </MenuItem>
                    )}
                    {moves.map(({ id, icon, label }) => (
                        <MenuItem key={id} id={id} icon={icon}>
                            {label()}
                        </MenuItem>
                    ))}
                    <MenuItem id="remove" icon={<Trash />} isDanger>
                        {m.automation_remove_step()}
                    </MenuItem>
                </Menu>
            </Popover>
        </MenuTrigger>
    );
}

export { TRIGGERS_NODE };
