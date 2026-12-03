import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { errorMessage } from '@clowdy/lib';
import { useEffect, useState } from 'react';

import { PickerList, PickerPopover } from '../../shared/PickerPopover';
import { useRootStore } from '../../stores';
import styles from './BranchPicker.module.css';
import { type BranchListing, branchOptions } from './branchChoices';
import { cachedBranchListing, readBranchListing } from './branchListings';

import type { PlaceFacts } from './gitFacts';

export function ComparisonBasePicker({
    facts,
    selected,
    anchor,
    onClose,
    onPick,
}: {
    facts: PlaceFacts;
    selected?: string;
    anchor: Element | null;
    onClose: () => void;
    onPick: (base: string) => void;
}) {
    const root = useRootStore();
    const [listing, setListing] = useState<BranchListing | undefined>(() => {
        const cached = cachedBranchListing(root.transport, facts.key);
        return cached?.isRepository ? cached : undefined;
    });
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(true);
    useEffect(() => {
        let active = true;
        readBranchListing(root.transport, facts.key)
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
    }, [root, facts]);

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
                    {listing && <ComparisonList listing={listing} selected={selected} onPick={onPick} />}
                    {loading && (
                        <div className={styles.status} role="status">
                            <Spinner size="xs" />
                            <Text variant="xs" color="secondary">
                                Loading branches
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
