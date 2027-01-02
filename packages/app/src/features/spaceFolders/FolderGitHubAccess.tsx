import { FormField } from '@clowdy/components/FormField';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { GITHUB_ACCESS_LEVELS, type GitHubAccessLevel, gitHubAccessLevelOf } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';

import { LinkButton } from '../../shared/LinkButton';
import { BackendRequestError } from '../backends/backendsStore';
import styles from './EditFolderDialog.module.css';

import type { BackendFolder, BackendFolderGitHub, BackendGitHubGrant } from '@clowdy/protocol';
import type { SpaceFolderSetup } from './SpaceFolderSetup';

type Level = GitHubAccessLevel | 'custom';
interface Known {
    found: BackendFolderGitHub;
    grant?: BackendGitHubGrant;
    /** What the grant allows now. Nothing when it is for another repository that had this name. */
    level: Level | null;
    /** Where GitHub is connected, when it is not yet. */
    connectPage?: string;
}

const LEVELS: Record<Level, { label: () => string; hint: () => string }> = {
    off: { label: m.desktop_folder_github_off, hint: m.desktop_folder_github_off_hint },
    read: { label: m.desktop_folder_github_read, hint: m.desktop_folder_github_read_hint },
    push: { label: m.desktop_folder_github_push, hint: m.desktop_folder_github_push_hint },
    merge: { label: m.desktop_folder_github_merge, hint: m.desktop_folder_github_merge_hint },
    custom: { label: m.desktop_folder_github_custom, hint: m.desktop_folder_github_custom_hint },
};
const CHOICES = Object.keys(GITHUB_ACCESS_LEVELS) as GitHubAccessLevel[];
const REASONS = {
    not_configured: m.desktop_folder_github_not_configured,
    not_bound: m.desktop_folder_github_not_bound,
    not_installed: m.desktop_folder_github_not_installed,
    not_covered: m.desktop_folder_github_not_covered,
    unavailable: m.desktop_folder_github_unavailable,
};

/** Whether the App may do all of a level. Turning the access off needs nothing. */
const isPossible = (level: Level, found: BackendFolderGitHub) =>
    level === 'custom' ||
    GITHUB_ACCESS_LEVELS[level].every(operation => 'operations' in found && found.operations.includes(operation));

export interface FolderGitHubAccess {
    known?: Known;
    /** There is nothing to choose here: an older Cloud, or not for this account. */
    isHidden: boolean;
    chosen: Level | null;
    choose: (level: Level) => void;
    isChanged: boolean;
    /** Somebody else changed it before this was saved. */
    isOutdated: boolean;
    /** Resolves to whether it was saved. */
    save: () => Promise<boolean>;
}

/** What the automations of a Space may do with the repository of a folder on GitHub, as an administrator sets it. `target` is absent where there is no such choice. */
export function useFolderGitHubAccess(
    target: { setup: SpaceFolderSetup; folder: BackendFolder } | undefined
): FolderGitHubAccess {
    const [known, setKnown] = useState<Known>();
    const [hasFailed, setFailed] = useState(false);
    const [picked, setPicked] = useState<Level>();
    const [isOutdated, setOutdated] = useState(false);
    const reads = useRef(0);
    const setup = target?.setup;
    const folderId = target?.folder.id;

    const load = useCallback(async () => {
        if (!setup || !folderId) return;
        const read = ++reads.current;
        try {
            const [found, grants] = await Promise.all([setup.gitHubOf(folderId), setup.gitHubGrants()]);
            if (read !== reads.current) return;
            const grant = grants.find(({ repository }) => repository === found.repository);
            const isAnother = grant && 'repositoryId' in found && found.repositoryId !== grant.repositoryId;
            const level = gitHubAccessLevelOf(grant?.operations ?? []);
            const isUnbound = 'reason' in found && found.reason === 'not_bound';
            // An older Cloud cannot say, and then the text names who connects it.
            const connectPage = isUnbound ? await setup.gitHubConnectPage().catch(() => undefined) : undefined;
            if (read !== reads.current) return;
            setKnown({
                found,
                grant,
                level: isAnother && level !== 'off' ? null : level,
                ...(connectPage && { connectPage }),
            });
        } catch {
            if (read === reads.current) setFailed(true);
        }
    }, [setup, folderId]);

    useEffect(() => {
        void load();
        return () => {
            reads.current++;
        };
    }, [load]);
    // The person comes back from the browser, where it was connected meanwhile.
    const isWaiting = known?.connectPage !== undefined;
    useEffect(() => {
        if (!isWaiting) return;
        const onFocus = () => void load();
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, [isWaiting, load]);

    const chosen = picked ?? known?.level ?? null;
    return {
        known,
        isHidden: !target || hasFailed,
        chosen,
        choose: level => {
            setPicked(level);
            setOutdated(false);
        },
        isChanged: picked !== undefined && picked !== known?.level,
        isOutdated,
        save: async () => {
            if (!setup || !known || picked === undefined || picked === 'custom') return false;
            const { found, grant } = known;
            const ids = 'repositoryId' in found ? found : grant;
            if (!ids) return false;
            try {
                await setup.setGitHubGrant({
                    repository: found.repository,
                    installationId: ids.installationId,
                    repositoryId: ids.repositoryId,
                    operations: [...GITHUB_ACCESS_LEVELS[picked]],
                    revision: grant?.revision ?? 0,
                });
                return true;
            } catch (error) {
                if (!(error instanceof BackendRequestError) || error.status !== 409) throw error;
                await load();
                setPicked(undefined);
                setOutdated(true);
                return false;
            }
        },
    };
}

export function FolderGitHubAccessField({
    access: { known, chosen, choose, isOutdated },
    isDisabled,
}: {
    access: FolderGitHubAccess;
    isDisabled: boolean;
}) {
    const found = known?.found;
    const levels: Level[] = known?.level === 'custom' ? [...CHOICES, 'custom'] : CHOICES;
    const items = levels.map(id => ({ id, label: LEVELS[id].label(), hint: LEVELS[id].hint() }));
    const problem = !found
        ? undefined
        : isOutdated
          ? m.desktop_folder_github_changed()
          : known.connectPage
            ? m.desktop_folder_github_not_connected()
            : 'reason' in found
              ? REASONS[found.reason]()
              : known.level === null
                ? m.desktop_folder_github_another()
                : levels.some(level => !isPossible(level, found))
                  ? m.desktop_folder_github_missing_permission()
                  : undefined;
    // What is on can always be turned off, also when GitHub is not reached.
    const isFixed = !found || ('reason' in found && known.level === 'off');
    return (
        <FormField layout="vertical" descriptionPlacement="bottom">
            <FormField.Label>{m.desktop_folder_github_label()}</FormField.Label>
            <Select
                size="md"
                aria-label={m.desktop_folder_github_label()}
                placeholder=""
                isDisabled={isDisabled || isFixed}
                valueDisplay="text"
                items={items}
                selectedKey={chosen}
                onSelectionChange={(level: Level | null) => {
                    if (level !== null) choose(level);
                }}
            >
                {({ id, label, hint }) => (
                    <ListBoxItem
                        id={id}
                        text={label}
                        textValue={label}
                        description={hint}
                        stacked
                        isDisabled={found && !isPossible(id, found)}
                    />
                )}
            </Select>
            {problem && (
                <Text role="status" variant="sm" color="warning" wrap="anywhere" className={styles.accessProblem}>
                    {problem}
                </Text>
            )}
            {known?.connectPage && (
                <div>
                    <LinkButton href={known.connectPage}>{m.org_services_connect({ service: 'GitHub' })}</LinkButton>
                </div>
            )}
            {!(found && 'reason' in found) && (
                <FormField.Description>{m.desktop_folder_github_devices()}</FormField.Description>
            )}
        </FormField>
    );
}
