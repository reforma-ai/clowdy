import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { errorMessage } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { PickerList, PickerPopover } from '../../shared/PickerPopover';
import styles from './BranchPicker.module.css';
import { baseDisplayName } from './baseName';
import { type BranchListing, branchOptions } from './branchChoices';
import { cachedBranchListing, readBranchListing } from './branchListings';

import type { PlaceFacts } from './gitFacts';

export const ComparisonBaseContent = observer(function ComparisonBaseContent({
    facts,
    selected,
    onPick,
}: {
    facts: PlaceFacts;
    selected?: string;
    onPick: (base: string) => void;
}) {
    const transport = usePlaceTransport();
    const [listing, setListing] = useState<BranchListing | undefined>(() => {
        const cached = cachedBranchListing(transport, facts.key);
        return cached?.isRepository ? cached : undefined;
    });
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(true);
    const status = facts.status.value;
    const head = status?.isRepository && status.head.kind !== 'detached' ? status.head.name : undefined;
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
        <div className={styles.body}>
            {(listing || loading) && (
                <ComparisonList listing={listing} head={head} loading={loading} selected={selected} onPick={onPick} />
            )}
            {error && (
                <div className={styles.reason} role="alert">
                    <Text variant="xs" color="danger" select="text">
                        {error}
                    </Text>
                </div>
            )}
        </div>
    );
});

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
    return (
        <PickerPopover
            anchor={anchor}
            aria-label={m.desktop_workspace_comparison_base()}
            options={[]}
            onPick={() => {}}
            onClose={onClose}
            content={
                <div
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
                    <ComparisonBaseContent facts={facts} selected={selected} onPick={onPick} />
                </div>
            }
        />
    );
}

function ComparisonList({
    listing,
    head,
    loading,
    selected,
    onPick,
}: {
    listing: BranchListing | undefined;
    head: string | undefined;
    loading: boolean;
    selected?: string;
    onPick: (name: string) => void;
}) {
    const listedHead = listing?.local.find(branch => branch.current)?.name;
    const options = useMemo(
        () =>
            listing
                ? branchOptions(listing, undefined, true).filter(
                      ({ id }) => id === listing.defaultBranch || (id !== head && id !== listedHead)
                  )
                : [],
        [listing, head, listedHead]
    );
    const localName = selected === undefined ? undefined : baseDisplayName(selected);
    const selectedId = listing?.local.some(branch => branch.name === localName) ? localName : selected;
    return (
        <PickerList
            options={options}
            selectedIds={selectedId ? [selectedId] : []}
            highlightSelected
            aria-label={m.desktop_workspace_branches()}
            placeholder={m.desktop_workspace_filter_branches()}
            loading={loading}
            onPick={onPick}
        />
    );
}
