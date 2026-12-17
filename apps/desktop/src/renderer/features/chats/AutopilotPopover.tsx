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
    applyAutopilotLevel,
    preferencesFromAutopilotPolicy,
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
import { readAutopilotProfiles, writeAutopilotProfile } from './chatModeMemory';
import { ReasoningSlider } from './ReasoningSlider';

import type { ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

export type { AutopilotGitContext };

export interface AutopilotPopoverProps {
    policy: AutopilotPolicy;
    profiles?: Partial<AutopilotLevelProfiles>;
    appliesLater?: boolean;
    onChange: (next: AutopilotPolicy) => void;
    onProfilesChange?: (next: Partial<AutopilotLevelProfiles>) => Promise<boolean> | void;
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

function persistProfilesFallback(profiles: Partial<AutopilotLevelProfiles>): void {
    for (const level of LEVELS) {
        const entry = profiles[level];
        if (entry) writeAutopilotProfile(level, entry);
    }
}

function AutopilotPopoverBody({
    policy,
    profiles,
    onChange,
    onProfilesChange,
    gitContext,
    onConfigureRole,
}: {
    policy: AutopilotPolicy;
    profiles?: Partial<AutopilotLevelProfiles>;
    onChange: (next: AutopilotPolicy) => void;
    onProfilesChange?: (next: Partial<AutopilotLevelProfiles>) => Promise<boolean> | void;
    gitContext: AutopilotGitContext;
    onConfigureRole?: (roleId: 'review' | 'design') => void;
}) {
    const outerOverlay = use(OverlayTriggerStateContext);
    const [previewLevel, setPreviewLevel] = useState<AutopilotLevel | undefined>();
    const [sliderHoverOpen, setSliderHoverOpen] = useState(false);

    const resolveProfiles = (): Partial<AutopilotLevelProfiles> => ({
        ...(profiles ?? readAutopilotProfiles()),
    });

    const saveProfiles = (next: Partial<AutopilotLevelProfiles>) => {
        if (onProfilesChange) return onProfilesChange(next);
        persistProfilesFallback(next);
    };

    const setLevel = (level: AutopilotLevel) => {
        const nextProfiles = resolveProfiles();
        if (!nextProfiles[policy.level]) {
            nextProfiles[policy.level] = preferencesFromAutopilotPolicy(policy);
            void saveProfiles(nextProfiles);
        }
        onChange(applyAutopilotLevel(policy, level, nextProfiles));
    };

    const openConfigure = () => {
        const nextProfiles = resolveProfiles();
        outerOverlay?.close();
        openAutopilotConfigureDialog({
            initialLevel: policy.level,
            activePolicy: policy,
            profiles: nextProfiles,
            gitContext,
            onChangeActivePolicy: onChange,
            onSaveProfiles: saveProfiles,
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
            <div className={styles.headerBlock}>
                <div className={styles.headerRow}>
                    <Text as="h3" variant="md" weight="semibold" className={styles.title}>
                        {autopilotModeTitle(shownLevel)}
                    </Text>
                    <Button size="sm" variant="filled" color="secondary" onPress={openConfigure}>
                        <Sliders aria-hidden="true" />
                        {m.desktop_autopilot_configure_role()}
                    </Button>
                </div>
                <Text as="p" variant="xs" color="secondary" className={styles.summary}>
                    {formatAutopilotPolicySummary(previewedPolicy, gitContext)}
                </Text>
            </div>

            <div className={styles.sliderSection}>
                <Tooltip
                    content={autopilotModeDescription(shownLevel)}
                    placement="top"
                    wrapTrigger
                    isOpen={previewLevel !== undefined || sliderHoverOpen}
                    onOpenChange={setSliderHoverOpen}
                    delay={250}
                    warmUp
                >
                    <ReasoningSlider
                        levels={LEVELS}
                        value={policy.level}
                        onChange={level => setLevel(level as AutopilotLevel)}
                        onPreviewChange={level => setPreviewLevel(level as AutopilotLevel | undefined)}
                        aria-label={m.desktop_conversation_autopilot()}
                        formatValue={autopilotLevelLabel}
                        inactive={shownLevel === 'off'}
                    />
                </Tooltip>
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
    onChange,
    onProfilesChange,
    projectId,
    place,
    isWorktree,
    onConfigureRole,
}: Omit<AutopilotPopoverProps, 'gitContext' | 'appliesLater'> & { projectId: ProjectId; place: Place }) {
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
            onChange={onChange}
            onProfilesChange={onProfilesChange}
            gitContext={resolved}
            onConfigureRole={onConfigureRole}
        />
    );
});

export function AutopilotPopover({
    policy,
    profiles,
    onChange,
    onProfilesChange,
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
                onChange={onChange}
                onProfilesChange={onProfilesChange}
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
            onChange={onChange}
            onProfilesChange={onProfilesChange}
            gitContext={gitContext ?? DEFAULT_GIT_CONTEXT}
            onConfigureRole={onConfigureRole}
        />
    );
}
