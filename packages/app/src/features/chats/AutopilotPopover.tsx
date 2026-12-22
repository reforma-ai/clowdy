import { Button } from '@clowdy/components/Button';
import { OverlayTriggerStateContext } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { Sliders } from '@clowdy/icons/14';
import {
    type AutopilotLevel,
    type AutopilotLevelProfiles,
    type AutopilotPolicy,
    type AutopilotPreferences,
    applyAutopilotLevel,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { use, useState } from 'react';
import { Dialog } from 'react-aria-components';

import { useGitFacts } from '../changes/useGitFacts';
import { openAutopilotConfigureDialog } from './AutopilotConfigureDialog';
import styles from './AutopilotPopover.module.css';
import {
    type AutopilotGitContext,
    autopilotLevelLabel,
    autopilotModeDescription,
    autopilotModeTitle,
    formatAutopilotPolicySummary,
} from './autopilotPolicyDisplay';
import { readAutopilotProfiles, writeAutopilotProfiles } from './chatModeMemory';
import { ReasoningSlider } from './ReasoningSlider';

import type { ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

export type { AutopilotGitContext };

export interface AutopilotPopoverProps {
    policy: AutopilotPolicy;
    profiles?: Partial<AutopilotLevelProfiles>;
    spaceProfiles?: Partial<AutopilotLevelProfiles>;
    spaceName?: string;
    onChange: (next: AutopilotPolicy) => void;
    onProfilesChange?: (next: Partial<AutopilotLevelProfiles>) => Promise<boolean> | void;
    onApplyProfileToAll?: (level: AutopilotLevel, preferences: AutopilotPreferences) => Promise<boolean> | void;
    gitContext?: AutopilotGitContext;
    projectId?: ProjectId;
    place?: Place;
    isWorktree?: boolean;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
}

const LEVELS: readonly AutopilotLevel[] = ['off', 'safe', 'full'];

const DEFAULT_GIT_CONTEXT: AutopilotGitContext = {
    isRepository: true,
    hasRemote: true,
    isWorktree: false,
};

function AutopilotPopoverBody({
    policy,
    profiles,
    spaceProfiles,
    spaceName,
    onChange,
    onProfilesChange,
    onApplyProfileToAll,
    gitContext,
    onConfigureRole,
}: {
    policy: AutopilotPolicy;
    profiles?: Partial<AutopilotLevelProfiles>;
    spaceProfiles?: Partial<AutopilotLevelProfiles>;
    spaceName?: string;
    onChange: (next: AutopilotPolicy) => void;
    onProfilesChange?: (next: Partial<AutopilotLevelProfiles>) => Promise<boolean> | void;
    onApplyProfileToAll?: (level: AutopilotLevel, preferences: AutopilotPreferences) => Promise<boolean> | void;
    gitContext: AutopilotGitContext;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
}) {
    const outerOverlay = use(OverlayTriggerStateContext);
    const [previewLevel, setPreviewLevel] = useState<AutopilotLevel | undefined>();

    const resolveProfiles = (): Partial<AutopilotLevelProfiles> => ({
        ...(profiles ?? readAutopilotProfiles()),
    });

    const saveProfiles = (next: Partial<AutopilotLevelProfiles>) => {
        if (onProfilesChange) return onProfilesChange(next);
        writeAutopilotProfiles(next);
    };

    const setLevel = (level: AutopilotLevel) => {
        onChange(applyAutopilotLevel(policy, level, resolveProfiles()));
    };

    const openConfigure = () => {
        const nextProfiles = resolveProfiles();
        outerOverlay?.close();
        openAutopilotConfigureDialog({
            initialLevel: policy.level,
            activePolicy: policy,
            profiles: nextProfiles,
            spaceProfiles,
            spaceName,
            gitContext,
            onChangeActivePolicy: onChange,
            onSaveProfiles: saveProfiles,
            onApplyToAllSpaces: onApplyProfileToAll,
            onConfigureRole,
        });
    };

    const shownLevel = previewLevel ?? policy.level;
    const previewedPolicy =
        previewLevel && previewLevel !== policy.level
            ? applyAutopilotLevel(policy, previewLevel, resolveProfiles())
            : policy;

    return (
        <Dialog aria-label={m.desktop_conversation_autopilot()} className={styles.root}>
            <div className={styles.header}>
                <div className={styles.headerText}>
                    <Text as="h3" variant="md" weight="semibold" className={styles.title}>
                        {autopilotModeTitle(shownLevel)}
                    </Text>
                    <Text as="p" variant="xs" color="secondary" className={styles.summary}>
                        {formatAutopilotPolicySummary(previewedPolicy, gitContext)}
                    </Text>
                </div>
                <Button
                    size="sm"
                    iconOnly
                    variant="filling"
                    color="secondary"
                    className={styles.configureBtn}
                    aria-label={m.desktop_autopilot_configure_role()}
                    tooltip={m.desktop_autopilot_configure_role()}
                    onPress={openConfigure}
                >
                    <Sliders aria-hidden="true" />
                </Button>
            </div>

            <div className={styles.sliderSection}>
                <ReasoningSlider
                    levels={LEVELS}
                    value={policy.level}
                    onChange={level => setLevel(level as AutopilotLevel)}
                    onPreviewChange={level => setPreviewLevel(level as AutopilotLevel | undefined)}
                    aria-label={m.desktop_conversation_autopilot()}
                    formatValue={autopilotLevelLabel}
                    inactive={shownLevel === 'off'}
                />
                <div className={styles.stops}>
                    {LEVELS.map(level => (
                        <Tooltip
                            key={level}
                            content={autopilotModeDescription(level)}
                            placement="top"
                            delay={250}
                            warmUp
                        >
                            <button
                                key={level}
                                type="button"
                                className={styles.stopLabel}
                                data-stop={level}
                                data-selected={shownLevel === level || undefined}
                                onClick={() => setLevel(level)}
                            >
                                {autopilotLevelLabel(level)}
                            </button>
                        </Tooltip>
                    ))}
                </div>
            </div>
        </Dialog>
    );
}

const AutopilotPopoverWithGit = observer(function AutopilotPopoverWithGit({
    policy,
    profiles,
    spaceProfiles,
    spaceName,
    onChange,
    onProfilesChange,
    onApplyProfileToAll,
    projectId,
    place,
    isWorktree,
    onConfigureRole,
}: Omit<AutopilotPopoverProps, 'gitContext'> & { projectId: ProjectId; place: Place }) {
    const resolvedWorktree = Boolean(isWorktree || place.workspace);
    const mainPlace: Place | undefined = place.workspace ? { folder: place.folder } : undefined;
    const facts = useGitFacts(projectId, place);
    const mainFacts = useGitFacts(projectId, mainPlace);

    const status = facts?.status.value;
    const mainStatus = place.workspace ? mainFacts?.status.value : status;
    const effectiveStatus = status ?? mainStatus;
    const targetBranch =
        mainStatus?.isRepository === true && (mainStatus.head.kind === 'branch' || mainStatus.head.kind === 'unborn')
            ? mainStatus.head.name
            : place.folder.settings?.baseBranch;

    const baseBranch = place.folder.settings?.baseBranch || 'main';
    const resolved: AutopilotGitContext = {
        isRepository: effectiveStatus ? effectiveStatus.isRepository : true,
        hasRemote: effectiveStatus?.isRepository === true ? effectiveStatus.origin : true,
        isWorktree: resolvedWorktree,
        ...(targetBranch && { targetBranch }),
        baseBranch,
    };

    return (
        <AutopilotPopoverBody
            policy={policy}
            profiles={profiles}
            spaceProfiles={spaceProfiles}
            spaceName={spaceName}
            onChange={onChange}
            onProfilesChange={onProfilesChange}
            onApplyProfileToAll={onApplyProfileToAll}
            gitContext={resolved}
            onConfigureRole={onConfigureRole}
        />
    );
});

export function AutopilotPopover({
    policy,
    profiles,
    spaceProfiles,
    spaceName,
    onChange,
    onProfilesChange,
    onApplyProfileToAll,
    gitContext,
    projectId,
    place,
    isWorktree,
    onConfigureRole,
}: AutopilotPopoverProps) {
    if (!gitContext && projectId && place) {
        return (
            <AutopilotPopoverWithGit
                policy={policy}
                profiles={profiles}
                spaceProfiles={spaceProfiles}
                spaceName={spaceName}
                onChange={onChange}
                onProfilesChange={onProfilesChange}
                onApplyProfileToAll={onApplyProfileToAll}
                projectId={projectId}
                place={place}
                isWorktree={isWorktree}
                onConfigureRole={onConfigureRole}
            />
        );
    }

    return (
        <AutopilotPopoverBody
            policy={policy}
            profiles={profiles}
            spaceProfiles={spaceProfiles}
            spaceName={spaceName}
            onChange={onChange}
            onProfilesChange={onProfilesChange}
            onApplyProfileToAll={onApplyProfileToAll}
            gitContext={gitContext ?? DEFAULT_GIT_CONTEXT}
            onConfigureRole={onConfigureRole}
        />
    );
}
