import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { ChevronLeft } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { BranchList } from './BranchList';
import styles from './BranchPicker.module.css';
import { newBranchStarts } from './branchChoices';
import { ComparisonBaseContent } from './ComparisonBasePicker';
import { openDeleteBranch } from './DeleteBranchDialog';
import { DirtyChoiceForm } from './DirtyChoiceForm';
import { type PlaceFacts } from './gitFacts';
import { NewBranchForm } from './NewBranchForm';
import { useBranchSwitch } from './useBranchSwitch';

import type { BranchSwitch } from './BranchSwitch';

export interface BranchPickerRepository {
    url: string;
    provider?: 'GitHub' | 'GitLab';
}

export interface BranchPickerProps {
    facts: PlaceFacts;
    /** The branch the place is on as the sidebar names it: the branch, or `Detached at 1a2b3c4`. */
    label: string;
    triggerStyle?: 'inline' | 'chip';
    repository?: BranchPickerRepository;
    onPickComparisonBase?: (base: string) => void;
    embeddedClose?: () => void;
    beginPreview?: () => () => boolean;
}

/**
 * The branch of the place as the title of the Changes sidebar and a button that changes it. The popover starts with search and lists unavailable branches at the end.
 * `New branch…` opens the form in the same popover. A press on a branch switches to it (`BranchSwitch`: the daemon refuses a merge or rebase under way, a run working there and a branch held elsewhere, and
 * says why, and the reason is shown inside the popover, selectable); the popover shuts when the switch was made, never on a refusal. While a switch runs the button and the branch's row show a spinner.
 * A tree with changes is asked about first, in the same popover (`DirtyChoiceForm`): leave them on the current branch as its stash, or bring them along.
 * A chat worktree must also be merged into its base. The branches are read each time the popover opens.
 */
export function BranchPicker(props: BranchPickerProps) {
    const model = useBranchSwitch(props.facts);
    const transport = usePlaceTransport();
    return (
        <BranchPickerView
            {...props}
            model={model}
            deleteBranch={(name, remote, isCurrent) => openDeleteBranch(model, transport, name, remote, isCurrent)}
        />
    );
}

/** The shared native UI, with all operations supplied by its place-scoped caller */
export const BranchPickerView = observer(function BranchPickerView({
    facts,
    label,
    triggerStyle = 'inline',
    repository,
    onPickComparisonBase,
    embeddedClose,
    beginPreview,
    model,
    deleteBranch: deleteSelectedBranch,
    createOnly = false,
    canSwitch = !createOnly,
    canCreate = true,
    canDeleteLocal = true,
}: BranchPickerProps & {
    canSwitch?: boolean;
    createOnly?: boolean;
    canCreate?: boolean;
    canDeleteLocal?: boolean;
    model: BranchSwitch;
    deleteBranch: (name: string, remote: boolean, isCurrent: () => boolean) => Promise<void>;
}) {
    const [isOpen, setIsOpen] = useState(false);
    const [page, setPage] = useState<'branches' | 'create' | 'base'>('branches');
    const [previewing, setPreviewing] = useState(false);
    const previewRequest = useRef<symbol | undefined>(undefined);
    useLayoutEffect(() => {
        setPreviewing(false);
        return () => {
            previewRequest.current = undefined;
        };
    }, [model]);

    const embedded = embeddedClose !== undefined;
    useEffect(() => {
        if (embedded) {
            model.dismiss();
            void model.load();
        }
    }, [model, embedded]);

    const close = () => (embeddedClose ? embeddedClose() : setIsOpen(false));
    const deleteBranch = async (name: string, remote: boolean) => {
        if (previewRequest.current || model.busy) return;

        const request = Symbol();
        previewRequest.current = request;
        const isCurrent = beginPreview?.() ?? (() => previewRequest.current === request);
        close();
        setPreviewing(true);
        try {
            await deleteSelectedBranch(name, remote, isCurrent);
        } finally {
            if (previewRequest.current === request) {
                previewRequest.current = undefined;
                setPreviewing(false);
            }
        }
    };
    const status = facts.status.value;
    const head = status?.isRepository === true ? status.head : undefined;
    const base = facts.base;
    const pickComparisonBase = facts.creatingPullRequest ? undefined : onPickComparisonBase;
    const changingBaseHere = onPickComparisonBase !== undefined && facts.changingBase;
    const showCreate = (on: boolean) => {
        model.dismiss();
        setPage(on ? 'create' : 'branches');
    };
    const trigger = (
        <Button
            variant={triggerStyle === 'chip' ? 'ghost' : 'inline'}
            color="secondary"
            size={triggerStyle === 'chip' ? 'xs' : 'unset'}
            truncate
            className={styles.trigger}
            contentClassName={styles.content}
            isPending={model.running !== undefined || changingBaseHere}
            isDisabled={
                previewing || (facts.changingBase && !changingBaseHere) || (model.busy && model.running === undefined)
            }
            spinnerPlacement="start"
            aria-label={m.desktop_git_current_branch_label({ label })}
            // Constant while the popover is open or not: a button that gains or loses its tooltip is drawn in another place of the tree, and would lose the focus the popover gives back.
            tooltip={triggerStyle === 'inline' ? m.desktop_git_current_branch_label({ label }) : undefined}
            tooltipPlacement="bottom"
            tooltipDisabled={isOpen}
        >
            <Text weight="medium" truncate className={styles.label} data-branch-name="">
                {label}
            </Text>
            {triggerStyle === 'inline' && <ChevronDown size={8} aria-hidden="true" className={styles.chevron} />}
        </Button>
    );

    const { choice } = model;
    const content = (
        <>
            {choice && (
                <DirtyChoiceForm
                    model={model}
                    choice={choice}
                    source={head?.kind === 'branch' ? head.name : undefined}
                    onSwitched={close}
                />
            )}
            {/* Kept while the choice is asked, so the name typed in the form is still there when the person goes back. */}
            <div hidden={choice !== undefined}>
                {page === 'base' && pickComparisonBase ? (
                    <div className={styles.body}>
                        <div className={styles.formHeader}>
                            <Button
                                variant="filling"
                                color="secondary"
                                size="sm"
                                iconOnly
                                aria-label={m.desktop_workspace_back_to_the_branches()}
                                onPress={() => setPage('branches')}
                            >
                                <ChevronLeft aria-hidden="true" />
                            </Button>
                            <Text className={styles.formTitle}>{m.desktop_workspace_comparison_base()}</Text>
                        </div>
                        <ComparisonBaseContent
                            facts={facts}
                            selected={base && 'name' in base ? base.name : undefined}
                            onPick={name => {
                                close();
                                pickComparisonBase(name);
                            }}
                        />
                    </div>
                ) : page === 'create' ? (
                    <NewBranchForm
                        model={model}
                        createOnly={createOnly}
                        starts={newBranchStarts(model.listing, head)}
                        onBack={() => showCreate(false)}
                        onSwitched={close}
                    />
                ) : (
                    <BranchList
                        model={model}
                        canSwitch={canSwitch}
                        canCreate={canCreate}
                        canDeleteLocal={canDeleteLocal}
                        localOnly={createOnly}
                        current={head?.kind === 'branch' ? head.name : undefined}
                        repository={repository}
                        onSwitched={close}
                        onCreate={() => showCreate(true)}
                        onChooseBase={pickComparisonBase ? () => setPage('base') : undefined}
                        onDelete={(name, remote) => void deleteBranch(name, remote)}
                    />
                )}
            </div>
        </>
    );

    if (embeddedClose) return content;

    return (
        <PopoverTrigger
            isOpen={isOpen}
            onOpenChange={open => {
                if (open && previewRequest.current) return;
                setIsOpen(open);
                setPage('branches');

                if (open) {
                    model.dismiss();
                    void model.load();
                }
            }}
        >
            {trigger}
            <Popover
                placement="bottom start"
                width={288}
                spacing="xs"
                aria-label={m.desktop_workspace_branches()}
                shouldCloseOnInteractOutside={element => !element.closest('[data-branch-context-menu]')}
            >
                {content}
            </Popover>
        </PopoverTrigger>
    );
});
