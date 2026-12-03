import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { errorMessage } from '@clowdy/lib';
import { useEffect, useRef, useState } from 'react';

import { PickerList, PickerPopover } from '../../shared/PickerPopover';
import { useRootStore } from '../../stores';
import styles from './BranchPicker.module.css';
import { type BranchListing, branchOptions } from './branchChoices';
import { gitFactsOf, placeRef } from './gitFacts';

import type { PlaceFacts } from './gitFacts';

export function ComparisonBasePicker({
    facts,
    selected,
    anchor,
    onClose,
}: {
    facts: PlaceFacts;
    selected?: string;
    anchor: Element | null;
    onClose: () => void;
}) {
    const root = useRootStore();
    const [listing, setListing] = useState<BranchListing>();
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(true);
    const [pending, setPending] = useState(false);
    const writing = useRef(false);
    useEffect(() => {
        let active = true;
        root.transport
            .getGitBranches(facts.key.projectId, placeRef(facts.key))
            .then(result => {
                if (!active) return;
                if (result.isRepository) setListing(result);
                else setError('This folder is not a repository');
            })
            .catch(reason => {
                if (active) setError(errorMessage(reason));
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => {
            active = false;
        };
    }, [root, facts]);

    const pick = async (baseBranch: string) => {
        const { projectId, folderId, workspaceId } = facts.key;
        if (writing.current) return;
        writing.current = true;
        setPending(true);
        setError(undefined);
        try {
            const result = await root.command(
                workspaceId
                    ? { type: 'workspace.setComparisonBase', projectId, workspaceId, baseBranch }
                    : { type: 'project.updateFolder', projectId, folderId, settings: { baseBranch } }
            );
            if (!result.ok) setError(result.error.message);
            else {
                gitFactsOf(root.transport).refresh(facts.key);
                onClose();
            }
        } catch (reason) {
            setError(errorMessage(reason));
        } finally {
            writing.current = false;
            setPending(false);
        }
    };
    return (
        <PickerPopover
            anchor={anchor}
            aria-label="Comparison base"
            options={[]}
            onPick={() => {}}
            onClose={() => {
                if (!writing.current) onClose();
            }}
            content={
                <div
                    className={styles.body}
                    onKeyDown={event => {
                        if (event.key !== 'Escape' || writing.current) return;
                        event.preventDefault();
                        event.stopPropagation();
                        onClose();
                        requestAnimationFrame(() => {
                            if (anchor instanceof HTMLElement && anchor.isConnected) anchor.focus();
                        });
                    }}
                >
                    {listing && !pending && <ComparisonList listing={listing} selected={selected} onPick={pick} />}
                    {(loading || pending) && (
                        <div className={styles.status} role="status">
                            <Spinner size="xs" />
                            <Text variant="xs" color="secondary">
                                {pending ? 'Changing base' : 'Loading branches'}
                            </Text>
                        </div>
                    )}
                    {error && (
                        <div className={styles.reason} role="alert">
                            <Text variant="xs" color="danger" select="text">
                                {error}
                            </Text>
                        </div>
                    )}
                </div>
            }
        />
    );
}

function ComparisonList({
    listing,
    selected,
    onPick,
}: {
    listing: BranchListing;
    selected?: string;
    onPick: (name: string) => void;
}) {
    const localName = selected?.startsWith('origin/') ? selected.slice('origin/'.length) : selected;
    const selectedId = listing.local.some(branch => branch.name === localName) ? localName : selected;
    return (
        <PickerList
            options={branchOptions(listing, undefined, true)}
            selectedIds={selectedId ? [selectedId] : []}
            highlightSelected
            aria-label="Branches"
            placeholder="Filter branches"
            onPick={onPick}
        />
    );
}
