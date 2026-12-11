import { Text } from '@clowdy/components/Text';
import { errorMessage } from '@clowdy/lib';
import { useEffect, useMemo, useState } from 'react';

import { useWorkspaceTransport } from '../../daemon/useWorkspaceTransport';
import { PickerList, PickerPopover } from '../../shared/PickerPopover';
import styles from './BranchPicker.module.css';
import { baseDisplayName } from './baseName';
import { type BranchListing, branchOptions } from './branchChoices';
import { cachedBranchListing, readBranchListing } from './branchListings';

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';
import type { PlaceFacts } from './gitFacts';

export function ComparisonBasePicker({
    facts,
    workspace,
    selected,
    anchor,
    onClose,
    onPick,
}: {
    workspace?: ChatWorkspaceScope;
    facts: PlaceFacts;
    selected?: string;
    anchor: Element | null;
    onClose: () => void;
    onPick: (base: string) => void;
}) {
    const transport = useWorkspaceTransport(workspace);
    const [listing, setListing] = useState<BranchListing | undefined>(() => {
        const cached = cachedBranchListing(transport, facts.key);
        return cached?.isRepository ? cached : undefined;
    });
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(true);
    useEffect(() => {
        let active = true;
        readBranchListing(transport, facts.key)
            .then(result => {
                if (!active) return;
                if (result.isRepository) setListing(result);
                else {
                    setListing(undefined);
                    setError('This folder is not a repository');
                }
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
    }, [transport, facts]);

    return (
        <PickerPopover
            anchor={anchor}
            aria-label="Comparison base"
            options={[]}
            onPick={() => {}}
            onClose={onClose}
            content={
                <div
                    className={styles.body}
                    onKeyDown={event => {
                        if (event.key !== 'Escape') return;
                        event.preventDefault();
                        event.stopPropagation();
                        onClose();
                        requestAnimationFrame(() => {
                            if (anchor instanceof HTMLElement && anchor.isConnected) anchor.focus();
                        });
                    }}
                >
                    {(listing || loading) && (
                        <ComparisonList listing={listing} loading={loading} selected={selected} onPick={onPick} />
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
    loading,
    selected,
    onPick,
}: {
    listing: BranchListing | undefined;
    loading: boolean;
    selected?: string;
    onPick: (name: string) => void;
}) {
    const options = useMemo(() => (listing ? branchOptions(listing, undefined, true) : []), [listing]);
    const localName = selected === undefined ? undefined : baseDisplayName(selected);
    const selectedId = listing?.local.some(branch => branch.name === localName) ? localName : selected;
    return (
        <PickerList
            options={options}
            selectedIds={selectedId ? [selectedId] : []}
            highlightSelected
            aria-label="Branches"
            placeholder="Filter branches"
            loading={loading}
            onPick={onPick}
        />
    );
}
