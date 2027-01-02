import type { GlobalPermissionPresetId } from './agents';
import type { CiEndState } from './ciRuns';
import type { MessageDescriptor } from './messages';

/**
 * The domain model, as clients see it. The daemon owns the truth; these are snapshots of it.
 * Ids are opaque strings. Times are epoch milliseconds.
 */

export type ProjectId = string;
export type FolderId = string;
export type WorkspaceId = string;
export type ChatId = string;
export type TaskId = string;
export type TaskLabelId = string;
export type RunId = string;
export type WorkflowRunId = string;
export type ArtifactId = string;

/** How a chat's orchestrator works: decides alone, or asks the user about significant forks. */
export type ChatMode = 'autopilot' | 'default';

/** Top-level Autopilot state shown on the chat control. */
export type AutopilotLevel = 'off' | 'safe' | 'full';

/** Active Autopilot preset restored when toggling out of `off`. */
export type ActiveAutopilotLevel = 'safe' | 'full';

/** Where an Autopilot chat delivers verified work when finishing. */
export type AutopilotDeliveryMode = 'none' | 'keep' | 'merge-checkout' | 'pr';

/** Which pull request review comments trigger triage in `Open PR` delivery mode. */
export type AutopilotTriageComments = 'bots' | 'all';

/** When finished CI (PR checks or push runs) wakes the agent without an explicit `ci-follow`. */
export type AutopilotCiWake = 'off' | 'failures' | 'all';

export interface AutopilotReviewPolicy {
    /** Run independent code review (`review` role) before finishing work. */
    code: boolean;
    /** Run visual/UI review (`design`/`qa` role) and permit autonomous browser checks. */
    visual: boolean;
}

export interface AutopilotTriagePolicy {
    /** Poll and fix merge conflicts and review comments on linked open PRs. Their checks are followed whether this is on or not (`ChatCiRun`). */
    enabled: boolean;
    /** Resolve merge conflicts on linked PRs. */
    conflicts?: boolean;
    /** Address PR review comments left by bots. */
    bots?: boolean;
    /** Address PR review comments left by human reviewers. */
    humans?: boolean;
    /** Legacy comment filter (`bots` + `humans` replace it; derived automatically when omitted). */
    comments?: AutopilotTriageComments;
    /** Post replies directly to PR review threads when addressing comments. */
    autoReply: boolean;
    /** Merge the PR when checks pass and no actionable blockers remain. */
    mergeWhenReady: boolean;
}

export interface ResolvedAutopilotTriage {
    enabled: boolean;
    conflicts: boolean;
    bots: boolean;
    humans: boolean;
    comments: AutopilotTriageComments;
    autoReply: boolean;
    mergeWhenReady: boolean;
}

export function resolveAutopilotTriage(triage: AutopilotTriagePolicy): ResolvedAutopilotTriage {
    // A policy of an older version may name `ci` alone, which is no triage any more: it must not read as one that names nothing and wants it all.
    const hasGranular =
        triage.conflicts !== undefined || triage.bots !== undefined || triage.humans !== undefined || 'ci' in triage;
    if (hasGranular) {
        const conflicts = Boolean(triage.conflicts);
        const bots = Boolean(triage.bots);
        const humans = Boolean(triage.humans);
        return {
            enabled: conflicts || bots || humans,
            conflicts,
            bots,
            humans,
            comments: humans ? 'all' : 'bots',
            autoReply: triage.autoReply,
            mergeWhenReady: triage.mergeWhenReady,
        };
    }
    const bots = triage.enabled;
    const humans = triage.enabled && triage.comments === 'all';
    return {
        enabled: triage.enabled,
        conflicts: triage.enabled,
        bots,
        humans,
        comments: humans ? 'all' : 'bots',
        autoReply: triage.autoReply,
        mergeWhenReady: triage.mergeWhenReady,
    };
}

export interface AutopilotDeliveryPolicy {
    mode: AutopilotDeliveryMode;
    triage: AutopilotTriagePolicy;
}

export interface AutopilotPolicy {
    level: AutopilotLevel;
    /** Preserved active level restored when toggling from `off` back on. */
    lastActiveLevel?: ActiveAutopilotLevel;
    /** Agent permission preset applied when running in this mode. */
    permissions?: GlobalPermissionPresetId;
    /** Clarify open decisions with the user via `ask_user` before acting. */
    grill?: boolean;
    /** Auto-answer `ask_user` questions after this many minutes (`0` waits forever). */
    grillTimeoutMinutes?: number;
    /** Continue automatically when the agent stops with open, unblocked tasks linked to the chat. */
    continueTasks?: boolean;
    /** Wake the agent when unsolicited CI finishes (linked PR checks or push runs). */
    ciWake?: AutopilotCiWake;
    /** Run tests and direct checks before finishing (defaults to `true`). */
    tests?: boolean;
    review: AutopilotReviewPolicy;
    delivery: AutopilotDeliveryPolicy;
}

/** Remembered upper Autopilot choices independent of the current mode ceiling. */
export interface AutopilotPreferences {
    permissions?: GlobalPermissionPresetId;
    grill: boolean;
    grillTimeoutMinutes?: number;
    continueTasks?: boolean;
    ciWake?: AutopilotCiWake;
    tests?: boolean;
    review: AutopilotReviewPolicy;
    delivery: AutopilotDeliveryPolicy;
}

/** Per-level remembered profiles (`Off`, `Safe`, `Full`) so each mode keeps its own setup. */
export type AutopilotLevelProfiles = Record<AutopilotLevel, AutopilotPreferences>;

const AUTOPILOT_LEVELS: readonly AutopilotLevel[] = ['off', 'safe', 'full'];

const AUTOPILOT_LEVEL_RANK: Record<AutopilotLevel, number> = {
    off: 0,
    safe: 1,
    full: 2,
};

function disabledTriage(): ResolvedAutopilotTriage {
    return {
        enabled: false,
        conflicts: false,
        bots: false,
        humans: false,
        comments: 'bots',
        autoReply: false,
        mergeWhenReady: false,
    };
}

function legacyRequiresFull(policy: Pick<AutopilotPolicy, 'delivery'>): boolean {
    if (policy.delivery.mode !== 'pr') return false;
    const triage = resolveAutopilotTriage(policy.delivery.triage);
    return triage.mergeWhenReady || (triage.humans && triage.autoReply);
}

function coerceActiveLevel(level: unknown, policy: Pick<AutopilotPolicy, 'delivery'>): ActiveAutopilotLevel {
    if (level === 'full') return 'full';
    if (level === 'safe') return 'safe';
    return legacyRequiresFull(policy) ? 'full' : 'safe';
}

export function defaultAutopilotPermissions(level: AutopilotLevel): GlobalPermissionPresetId {
    return level === 'off' ? 'auto' : 'full';
}

export function defaultAutopilotGrillTimeoutMinutes(level: AutopilotLevel): number {
    return level === 'off' ? 0 : 10;
}

export function defaultAutopilotContinueTasks(level: AutopilotLevel): boolean {
    return level !== 'off';
}

export function defaultAutopilotCiWake(level: AutopilotLevel): AutopilotCiWake {
    return level === 'off' ? 'off' : 'all';
}

function normalizeGrillTimeoutMinutes(minutes: number | undefined, level: AutopilotLevel): number {
    if (typeof minutes !== 'number' || !Number.isFinite(minutes)) {
        return defaultAutopilotGrillTimeoutMinutes(level);
    }
    return Math.max(0, Math.min(1440, Math.floor(minutes)));
}

export function preferencesFromAutopilotPolicy(policy: AutopilotPolicy): AutopilotPreferences {
    return {
        permissions: policy.permissions ?? defaultAutopilotPermissions(policy.level),
        grill: policy.grill ?? policy.level !== 'full',
        grillTimeoutMinutes: normalizeGrillTimeoutMinutes(policy.grillTimeoutMinutes, policy.level),
        continueTasks: policy.continueTasks ?? defaultAutopilotContinueTasks(policy.level),
        ciWake: policy.ciWake ?? defaultAutopilotCiWake(policy.level),
        tests: policy.tests ?? true,
        review: { ...policy.review },
        delivery: {
            mode: policy.delivery.mode,
            triage: resolveAutopilotTriage(policy.delivery.triage),
        },
    };
}

/** Minimum Autopilot level needed to execute `policy.delivery` without clamping. */
export function minimumAutopilotLevelForPolicy(policy: Pick<AutopilotPolicy, 'delivery'>): AutopilotLevel {
    if (policy.delivery.mode !== 'pr') return 'off';
    const triage = resolveAutopilotTriage(policy.delivery.triage);
    return triage.mergeWhenReady || (triage.humans && triage.autoReply) ? 'full' : 'safe';
}

/** Enforce the `Off / Safe / Full` ceiling on `delivery` while preserving `level`, `grill`, and `review`. */
export function clampAutopilotPolicyForLevel(policy: AutopilotPolicy): AutopilotPolicy {
    const resolved = resolveAutopilotTriage(policy.delivery.triage);
    if (policy.level === 'off') {
        const mode: AutopilotDeliveryMode = policy.delivery.mode === 'pr' ? 'keep' : policy.delivery.mode;
        const triage = disabledTriage();
        const unchanged =
            mode === policy.delivery.mode &&
            !policy.delivery.triage.enabled &&
            !policy.delivery.triage.conflicts &&
            !policy.delivery.triage.bots &&
            !policy.delivery.triage.humans &&
            !policy.delivery.triage.autoReply &&
            !policy.delivery.triage.mergeWhenReady;
        return unchanged ? policy : { ...policy, delivery: { mode, triage } };
    }

    if (policy.level === 'safe') {
        const triage: ResolvedAutopilotTriage = {
            ...resolved,
            autoReply: resolved.humans ? false : resolved.autoReply,
            mergeWhenReady: false,
        };
        const unchanged =
            triage.autoReply === Boolean(policy.delivery.triage.autoReply) &&
            !policy.delivery.triage.mergeWhenReady &&
            policy.delivery.triage.enabled === triage.enabled &&
            policy.delivery.triage.conflicts === triage.conflicts &&
            policy.delivery.triage.bots === triage.bots &&
            policy.delivery.triage.humans === triage.humans;
        return unchanged
            ? policy
            : {
                  ...policy,
                  delivery: { mode: policy.delivery.mode, triage },
              };
    }

    const unchanged =
        policy.delivery.triage.enabled === resolved.enabled &&
        policy.delivery.triage.conflicts === resolved.conflicts &&
        policy.delivery.triage.bots === resolved.bots &&
        policy.delivery.triage.humans === resolved.humans;
    return unchanged ? policy : { ...policy, delivery: { mode: policy.delivery.mode, triage: resolved } };
}

/** Auto-promote `policy.level` upward when delivery options exceed its current ceiling (never demotes). */
export function promoteAutopilotPolicyLevel(policy: AutopilotPolicy): AutopilotPolicy {
    const required = minimumAutopilotLevelForPolicy(policy);
    const nextLevel = AUTOPILOT_LEVEL_RANK[required] > AUTOPILOT_LEVEL_RANK[policy.level] ? required : policy.level;
    const lastActiveLevel: ActiveAutopilotLevel = nextLevel === 'off' ? (policy.lastActiveLevel ?? 'safe') : nextLevel;
    return clampAutopilotPolicyForLevel({
        ...policy,
        level: nextLevel,
        lastActiveLevel,
    });
}

/** Effective CLI/tool permission boundary (`safe` vs `full`) for an active Autopilot policy. */
export function autopilotPermissionTier(policy: Pick<AutopilotPolicy, 'level'>): 'safe' | 'full' {
    return policy.level === 'full' ? 'full' : 'safe';
}

export function defaultAutopilotPolicy(level: AutopilotLevel = 'off'): AutopilotPolicy {
    if (level === 'full') {
        return {
            level: 'full',
            lastActiveLevel: 'full',
            permissions: 'full',
            grill: false,
            grillTimeoutMinutes: 10,
            continueTasks: true,
            ciWake: 'all',
            tests: true,
            review: { code: true, visual: true },
            delivery: {
                mode: 'pr',
                triage: {
                    enabled: true,
                    conflicts: true,
                    bots: true,
                    humans: true,
                    comments: 'all',
                    autoReply: true,
                    mergeWhenReady: false,
                },
            },
        };
    }

    if (level === 'safe') {
        return {
            level: 'safe',
            lastActiveLevel: 'safe',
            permissions: 'full',
            grill: true,
            grillTimeoutMinutes: 10,
            continueTasks: true,
            ciWake: 'all',
            tests: true,
            review: { code: true, visual: true },
            delivery: {
                mode: 'pr',
                triage: {
                    enabled: true,
                    conflicts: true,
                    bots: true,
                    humans: false,
                    comments: 'bots',
                    autoReply: true,
                    mergeWhenReady: false,
                },
            },
        };
    }

    return {
        level: 'off',
        lastActiveLevel: 'safe',
        permissions: 'auto',
        grill: true,
        grillTimeoutMinutes: 0,
        continueTasks: false,
        ciWake: 'off',
        tests: true,
        review: { code: false, visual: false },
        delivery: {
            mode: 'keep',
            triage: {
                enabled: false,
                conflicts: false,
                bots: false,
                humans: false,
                comments: 'bots',
                autoReply: false,
                mergeWhenReady: false,
            },
        },
    };
}

export function chatModeForAutopilotLevel(level: AutopilotLevel): ChatMode {
    return level === 'off' ? 'default' : 'autopilot';
}

export function resolveAutopilotPolicy(
    policy: AutopilotPolicy | undefined,
    mode: ChatMode,
    savedProfiles?: Partial<AutopilotLevelProfiles>
): AutopilotPolicy {
    if (savedProfiles !== undefined) {
        let level: AutopilotLevel = mode === 'default' ? 'off' : 'safe';
        let lastActiveLevel: ActiveAutopilotLevel | undefined;
        if (policy) {
            const clean = normalizeAutopilotPolicy(policy) ?? policy;
            if (mode === 'default' && clean.level !== 'off') {
                level = 'off';
                lastActiveLevel = clean.level;
            } else if (mode === 'autopilot' && clean.level === 'off') {
                level = clean.lastActiveLevel ?? 'safe';
                lastActiveLevel = level;
            } else {
                level = clean.level;
                lastActiveLevel = clean.lastActiveLevel;
            }
        }
        const base = defaultAutopilotPolicy(level);
        return applyAutopilotLevel(
            { ...base, ...(lastActiveLevel !== undefined && { lastActiveLevel }) },
            level,
            savedProfiles
        );
    }

    if (!policy) {
        return defaultAutopilotPolicy(mode === 'default' ? 'off' : 'safe');
    }

    const clean = normalizeAutopilotPolicy(policy) ?? policy;

    // Keep legacy callers setting only `mode` consistent with `level`.
    if (mode === 'default' && clean.level !== 'off') {
        const continueTasks =
            policy.continueTasks === undefined || clean.continueTasks === defaultAutopilotContinueTasks(clean.level)
                ? defaultAutopilotContinueTasks('off')
                : clean.continueTasks;
        const ciWake =
            policy.ciWake === undefined || clean.ciWake === defaultAutopilotCiWake(clean.level)
                ? defaultAutopilotCiWake('off')
                : clean.ciWake;
        return clampAutopilotPolicyForLevel({
            ...clean,
            level: 'off',
            lastActiveLevel: clean.level,
            grill: clean.grill ?? true,
            grillTimeoutMinutes: clean.grillTimeoutMinutes ?? defaultAutopilotGrillTimeoutMinutes('off'),
            continueTasks,
            ciWake,
        });
    }

    if (mode === 'autopilot' && clean.level === 'off') {
        const target = clean.lastActiveLevel ?? 'safe';
        if (
            !clean.review.code &&
            !clean.review.visual &&
            clean.delivery.mode === 'keep' &&
            clean.grill !== false &&
            clean.tests !== false &&
            (clean.grillTimeoutMinutes ?? 0) === 0 &&
            clean.continueTasks !== true &&
            (clean.ciWake ?? 'off') === 'off'
        ) {
            return defaultAutopilotPolicy(target);
        }
        return clampAutopilotPolicyForLevel({
            ...clean,
            level: target,
            grill: clean.grill ?? target !== 'full',
            grillTimeoutMinutes: clean.grillTimeoutMinutes ?? defaultAutopilotGrillTimeoutMinutes(target),
            continueTasks: clean.continueTasks ?? defaultAutopilotContinueTasks(target),
            ciWake: clean.ciWake ?? defaultAutopilotCiWake(target),
        });
    }

    return clean;
}

export function normalizeAutopilotPolicy(policy: AutopilotPolicy | undefined): AutopilotPolicy | undefined {
    if (!policy) return undefined;
    // Migrate legacy 'push' delivery mode to 'keep' (pushing on commit is controlled by gitAutoSync).
    const mode = (policy.delivery.mode as string) === 'push' ? 'keep' : policy.delivery.mode;
    const triage = resolveAutopilotTriage(policy.delivery.triage);
    const delivery = { mode, triage };
    const rawLevel = policy.level as string;
    const level: AutopilotLevel = rawLevel === 'off' ? 'off' : coerceActiveLevel(rawLevel, { delivery });
    const lastActiveLevel: ActiveAutopilotLevel | undefined =
        level === 'off'
            ? policy.lastActiveLevel === undefined
                ? undefined
                : coerceActiveLevel(policy.lastActiveLevel, { delivery })
            : level;
    const grill = policy.grill ?? level !== 'full';
    const grillTimeoutMinutes = normalizeGrillTimeoutMinutes(policy.grillTimeoutMinutes, level);
    const continueTasks = policy.continueTasks ?? defaultAutopilotContinueTasks(level);
    const ciWake = policy.ciWake ?? defaultAutopilotCiWake(level);
    const tests = policy.tests ?? true;
    const base: AutopilotPolicy = {
        ...policy,
        level,
        ...(lastActiveLevel !== undefined && { lastActiveLevel }),
        grill,
        grillTimeoutMinutes,
        continueTasks,
        ciWake,
        tests,
        delivery,
    };
    const clamped = clampAutopilotPolicyForLevel(base);
    const unchanged =
        clamped.level === policy.level &&
        clamped.lastActiveLevel === policy.lastActiveLevel &&
        clamped.permissions === policy.permissions &&
        clamped.grill === policy.grill &&
        clamped.grillTimeoutMinutes === policy.grillTimeoutMinutes &&
        clamped.continueTasks === policy.continueTasks &&
        clamped.ciWake === policy.ciWake &&
        clamped.tests === policy.tests &&
        clamped.delivery.mode === policy.delivery.mode &&
        clamped.delivery.triage.conflicts === policy.delivery.triage.conflicts &&
        clamped.delivery.triage.bots === policy.delivery.triage.bots &&
        clamped.delivery.triage.humans === policy.delivery.triage.humans &&
        clamped.delivery.triage.enabled === policy.delivery.triage.enabled &&
        clamped.delivery.triage.autoReply === policy.delivery.triage.autoReply &&
        clamped.delivery.triage.mergeWhenReady === policy.delivery.triage.mergeWhenReady;
    return unchanged ? policy : clamped;
}

/** Switch `current` to `targetLevel` using the remembered profile for `targetLevel` and filtering by its ceiling. */
export function applyAutopilotLevel(
    current: AutopilotPolicy,
    targetLevel: AutopilotLevel,
    savedProfiles?: Partial<AutopilotLevelProfiles>
): AutopilotPolicy {
    const lastActiveLevel: ActiveAutopilotLevel =
        targetLevel === 'off'
            ? current.level === 'off'
                ? (current.lastActiveLevel ?? 'safe')
                : current.level
            : targetLevel;

    const profile = savedProfiles?.[targetLevel] ?? preferencesFromAutopilotPolicy(defaultAutopilotPolicy(targetLevel));

    return clampAutopilotPolicyForLevel({
        level: targetLevel,
        lastActiveLevel,
        permissions: profile.permissions ?? defaultAutopilotPermissions(targetLevel),
        grill: profile.grill,
        grillTimeoutMinutes: normalizeGrillTimeoutMinutes(profile.grillTimeoutMinutes, targetLevel),
        continueTasks: profile.continueTasks ?? defaultAutopilotContinueTasks(targetLevel),
        ciWake: profile.ciWake ?? defaultAutopilotCiWake(targetLevel),
        tests: profile.tests ?? true,
        review: { ...profile.review },
        delivery: {
            mode: profile.delivery.mode,
            triage: resolveAutopilotTriage(profile.delivery.triage),
        },
    });
}

export function toggleAutopilotPolicy(
    policy: AutopilotPolicy,
    savedProfiles?: Partial<AutopilotLevelProfiles>
): AutopilotPolicy {
    if (policy.level === 'off') {
        return applyAutopilotLevel(policy, policy.lastActiveLevel === 'full' ? 'full' : 'safe', savedProfiles);
    }

    return applyAutopilotLevel(policy, 'off', savedProfiles);
}

export function applyAutopilotPreset(
    policy: AutopilotPolicy,
    level: AutopilotLevel,
    savedProfiles?: Partial<AutopilotLevelProfiles>
): AutopilotPolicy {
    return applyAutopilotLevel(policy, level, savedProfiles);
}

/** Normalizes and clamps each level entry in an `AutopilotLevelProfiles` map to its ceiling. */
export function normalizeAutopilotProfiles(
    input: Partial<AutopilotLevelProfiles> | undefined
): Partial<AutopilotLevelProfiles> {
    if (!input) return {};
    const normalized: Partial<AutopilotLevelProfiles> = {};
    for (const level of AUTOPILOT_LEVELS) {
        const profile = input[level];
        if (!profile) continue;
        const clamped = clampAutopilotPolicyForLevel({
            ...defaultAutopilotPolicy(level),
            level,
            ...(profile.permissions !== undefined && { permissions: profile.permissions }),
            grill: profile.grill,
            ...(profile.grillTimeoutMinutes !== undefined && { grillTimeoutMinutes: profile.grillTimeoutMinutes }),
            ...(profile.continueTasks !== undefined && { continueTasks: profile.continueTasks }),
            ...(profile.ciWake !== undefined && { ciWake: profile.ciWake }),
            tests: profile.tests ?? true,
            review: { ...profile.review },
            delivery: {
                mode: profile.delivery.mode,
                triage: resolveAutopilotTriage(profile.delivery.triage),
            },
        });
        normalized[level] = preferencesFromAutopilotPolicy(clamped);
    }
    return normalized;
}

/** Merges per-space Autopilot profile overrides on top of global profiles for each mode level. */
export function resolveSpaceAutopilotProfiles(
    globalProfiles: Partial<AutopilotLevelProfiles> | undefined,
    spaceProfiles: Partial<AutopilotLevelProfiles> | undefined
): Partial<AutopilotLevelProfiles> {
    const merged: Partial<AutopilotLevelProfiles> = {};
    for (const level of AUTOPILOT_LEVELS) {
        const entry = spaceProfiles?.[level] ?? globalProfiles?.[level];
        if (entry) merged[level] = entry;
    }
    return merged;
}

/** Where an implicitly based new worktree starts. */
export type WorktreeStart = 'checkout' | 'base';

export interface Project {
    id: ProjectId;
    name: string;
    /**
     * The folders the project works in, at least one, in the person's order. The first is the main folder: agents work in it, and its own
     * `AGENTS.md` or `CLAUDE.md` is theirs; the others reach them as additional folders. A folder may be in other projects too.
     */
    folders: ProjectFolder[];
    /** Task prefix shown on cards, e.g. `CLW` gives `CLW-12`. */
    taskPrefix: string;
    settings: ProjectSettings;
    createdAt: number;
    /** Where the person put the project in their own order, lower first. The personal space is always listed first, whatever its number. */
    position: number;
    /**
     * The person's own space: a folder in the app's data for chats that belong to no repository. Exactly one project is, the daemon makes it
     * at its first start, it is listed first, and it cannot be renamed, moved or removed.
     */
    personal?: boolean;
}

/** One folder of a project: any folder on the machine, a git repository or not. */
export interface ProjectFolder {
    /** Stays while the folder belongs to the project, whatever its place in the list. */
    id: FolderId;
    /** Absolute, with symbolic links resolved. */
    path: string;
    /** What the worktrees made from this folder need: the branch they start from and a setup. Belongs to this folder of this project (the same path in another project has its own). Absent when none is set. */
    settings?: FolderSettings;
}

/** The settings of one folder of a project, for the worktrees chats make from it. */
export interface FolderSettings {
    /** Optional display name within this project. */
    name?: string;
    /** The branch a new worktree starts from (`main`, `origin/next`), in place of the folder's default branch; one the repository does not have is skipped. */
    baseBranch?: string;
    /** What makes a new worktree ready to run. */
    setup?: WorkspaceSetup;
}

/** Run by `Prepare workspace` after a worktree is checked out: files copied from the folder's main checkout, then one command. */
export interface WorkspaceSetup {
    /** Relative paths below the folder, or with a `*` in the last segment (`.env*`), copied when they exist in the main checkout and not in the worktree. */
    files: string[];
    /** A script for the system's shell (`sh -c`, `cmd /c` on Windows), run in the worktree. */
    command?: string;
}

/** The main folder of a project: the first of its folders, where its agents work. */
export function mainFolder(project: Pick<Project, 'folders'>): ProjectFolder {
    return project.folders[0] as ProjectFolder;
}

/** The open chats that work in removed folders, including the threads that archive with them. */
export function chatsForRemovedFolders(
    chats: readonly Chat[],
    previousMain: FolderId,
    removed: ReadonlySet<FolderId>,
    pinnedToRemoved: ReadonlySet<ChatId> = new Set()
): Chat[] {
    const children = new Map<ChatId, Chat[]>();
    for (const chat of chats) {
        if (!chat.parentChatId) continue;
        const siblings = children.get(chat.parentChatId) ?? [];
        siblings.push(chat);
        children.set(chat.parentChatId, siblings);
    }
    const pending = chats.filter(
        chat =>
            chat.archivedAt === undefined &&
            (pinnedToRemoved.has(chat.id) || removed.has(chat.workspace?.folderId ?? chat.folderId ?? previousMain))
    );
    const seen = new Set<ChatId>();
    for (const chat of pending) {
        if (seen.has(chat.id)) continue;
        seen.add(chat.id);
        for (const child of children.get(chat.id) ?? []) pending.push(child);
    }
    // Match the order of a normal archive: a parent is passed before its children.
    const affected = chats.filter(chat => seen.has(chat.id) && (!chat.parentChatId || !seen.has(chat.parentChatId)));
    for (const chat of affected) {
        for (const child of children.get(chat.id) ?? []) affected.push(child);
    }
    return affected.filter(chat => chat.archivedAt === undefined);
}

/**
 * A short name for each folder, in the same order: the custom name or the last part of the path, with `-2`, `-3`… after
 * a name an earlier folder already has. No two names are the same, even when a folder is itself called `app-2`.
 */
export function folderNames(
    folders: readonly (Pick<ProjectFolder, 'path'> & Partial<Pick<ProjectFolder, 'settings'>>)[]
): string[] {
    const taken = new Set<string>();

    return folders.map(({ path, settings }) => {
        const base = settings?.name || path.split(/[\\/]/).filter(Boolean).at(-1) || path;
        let name = base;

        for (let count = 2; taken.has(name); count++) {
            name = `${base}-${count}`;
        }

        taken.add(name);

        return name;
    });
}

/**
 * What the daemon reads about a project when it is asked (`GET /v1/projects/info`): things that change outside the app or that no
 * snapshot carries, for the page that manages projects.
 */
export interface ProjectInfo {
    projectId: ProjectId;
    /** One entry per folder, in the project's order. */
    folders: ProjectFolderInfo[];
    chats: number;
    tasks: number;
    /** Runs that are not finished. Removing the project or choosing another main folder waits until there are none. */
    activeRuns: number;
    /**
     * The worktrees the project has a row of, read as the folders are: the ones its chats work in (one gone from the disk is there with `exists: false`, so the chat can say it is
     * gone) and the ones a new-chat page opened (`workspace.open`) that no chat works in yet, which are there only while they are on the disk and in a folder the project has. Absent when there are none. Not
     * every worktree git lists for a folder: that is `FolderGit.worktrees`.
     */
    workspaces?: ProjectWorkspaceInfo[];
}

export interface ProjectFolderInfo {
    folderId: FolderId;
    /**
     * False when the folder is gone (moved or deleted). Without its main folder the project cannot work until the folders change; another
     * missing folder is left out of what the agents get.
     */
    exists: boolean;
    /** The `origin` remote as git prints it (`git@github.com:acme/app.git`); absent without a remote, or when the folder is not a repository. */
    remoteUrl?: string;
    /**
     * The branch the folder has checked out, or on a detached HEAD the short hash of the commit (with `detached`); absent when the folder is not a repository or is
     * missing.
     */
    branch?: string;
    /** `branch` is a short commit hash, since HEAD points at a commit and not at a branch. */
    detached?: true;
    /** The folder came with the Space and has nothing to work with here yet; absent once it does. */
    setup?: FolderSetupState;
    /** How many chats work in this folder by choice (`Chat.folderId`): they go back to the main folder when the folder leaves the project. */
    chats: number;
}

/** What a Space folder still needs on this machine: a clone of its repository, or, without one, the user to say where its files are. */
export interface FolderSetupState {
    /** The repository to clone into the folder. */
    cloneUrl?: string;
    /** The folder has other files in it, which a clone has to move aside first (`GitCloneRequest.moveAside`). */
    hasFiles?: true;
    /** It is being cloned into the folder now, by whoever asked: nothing works in it until that ends. */
    cloning?: true;
}

/** What `GET /v1/projects/info` reads of one workspace (a worktree a chat works in, or a new-chat page opened): whether it is there and the branch it has checked out now. */
export interface ProjectWorkspaceInfo {
    workspaceId: WorkspaceId;
    /** False when the worktree's folder is gone from the disk, or was not made yet. */
    exists: boolean;
    /** The branch checked out in it, or on a detached HEAD the short hash of the commit (with `detached`); absent when it does not exist or is no repository. */
    branch?: string;
    detached?: true;
}

/** Who a task is assigned to: a person of the Organization, or one of its AI roles. Assigning a role starts no agent by itself, only an automation whose trigger names it. */
export interface TaskAssigneeRef {
    kind: 'user' | 'role';
    id: string;
}

export interface TaskAssignee extends TaskAssigneeRef {
    /** On a task, the last known name: it stays when the person left or the role was removed. */
    name: string;
}

/** A technical limit, far above what a task needs. */
export const MAX_TASK_ASSIGNEES = 50;

/** One text for both kinds, for a key in a list and for comparing. */
export const assigneeKey = ({ kind, id }: TaskAssigneeRef): string => `${kind}:${id}`;

/** The list after some were taken off and others put at its end. Who is there already keeps their place. */
export function changedAssignees<T extends TaskAssigneeRef>(
    current: readonly T[],
    { add = [], remove = [] }: { add?: readonly T[]; remove?: readonly TaskAssigneeRef[] }
): T[] {
    const gone = new Set(remove.map(assigneeKey));
    const kept = current.filter(item => !gone.has(assigneeKey(item)));
    return [...new Map([...kept, ...add].map(item => [assigneeKey(item), item])).values()];
}

/** The list a task has. A server older than the list names one person, without the name. */
export const assigneesOf = (task: {
    assignees?: readonly TaskAssignee[];
    assigneeUserId?: string | null;
}): readonly TaskAssignee[] =>
    task.assignees ?? (task.assigneeUserId ? [{ kind: 'user', id: task.assigneeUserId, name: '' }] : []);

export function localTaskAssignees(): TaskAssignee[] {
    return [{ kind: 'user', id: LOCAL_TASK_ASSIGNEE_ID, name: 'Me' }];
}

export interface ProjectSettings {
    /** Concurrent runs for this project; the daemon also applies a global cap. */
    maxParallelRuns?: number;
    /** @deprecated Legacy space default; new chats use the app-wide or daemon default. */
    engine?: EngineId | typeof LAST_USED;
    /** @deprecated Legacy space default; new chats use the app-wide mode. */
    chatMode?: ChatMode | typeof LAST_USED;
    /** @deprecated Legacy model for the former space-specific agent. */
    model?: string;
    /** @deprecated Legacy reasoning level for the former space-specific model. */
    effort?: string;
    /**
     * The picture the person uploaded for the project, as the app made it: a small square PNG as a `data:image/png;base64,` URL. The project
     * menu and the project list show it in place of the folder icon. `NO_PROJECT_ICON` keeps the folder icon. Left out, they show the icon
     * the daemon finds in the main folder (`GET /v1/projects/:id/icon`), or the folder icon. The personal space has none.
     */
    icon?: string;
    /** Not used by the daemon: agents decide about branches themselves. Kept so older settings stay valid. */
    targetBranch?: string;
    /** Per-space Autopilot profile overrides layered over global profiles. */
    autopilotProfiles?: Partial<AutopilotLevelProfiles>;
}

/** The id of an agent the daemon can run: `claude`, `codex`, `cursor`, a custom agent's id, or `fake` (the scripted demo engine). */
export type EngineId = string;

/**
 * The new-chat preference that keeps what the person picked last on their computer, in place of an agent or a mode. Only the app knows
 * what that was, so the daemon reads it as no choice. It cannot be an agent's id, which never starts with `~`.
 */
export const LAST_USED = '~last-used';

/** `ProjectSettings.icon` of a project the person took the icon from: it shows the folder icon, even with a favicon in its main folder. */
export const NO_PROJECT_ICON = 'none';

export interface Chat {
    /** A conversation belonging to the side chats panel. */
    sideChat?: boolean;
    id: ChatId;
    projectId: ProjectId;
    title: string;
    mode: ChatMode;
    /** Granular Autopilot review, delivery, and safety policy for this chat. */
    autopilotPolicy?: AutopilotPolicy;
    /**
     * The agent that answers this chat, with the model and reasoning level it runs on, in the agent's own spelling.
     * Chosen with the chat or by a message that hands off to a fresh provider session. `model` and `effort` may change between turns.
     * Absent on a chat that has not been given one: the first message then takes the project's or the daemon's.
     */
    engine?: EngineId;
    model?: string;
    effort?: string;
    /** Explicit opt-in to the model’s faster execution tier. */
    fast?: boolean;
    /** The orchestrator run that answers this chat, once the first message started one. */
    orchestratorRunId?: RunId;
    /**
     * Set on a thread: a chat that an agent of this chat started (`clowdy thread spawn`). The thread is a chat like any other, with its own agent, queue
     * and composer, which the person may open and write to; the link only places it below this chat in the list and decides who is told when it stops.
     * Absent on a chat the person made.
     */
    parentChatId?: ChatId;
    /** Role selected when this delegated chat was created, including its name at that time. */
    delegationRole?: { id: string; label: string };
    /**
     * Set on a worker: the chat that carries out one attempt of one `agent()` call of a workflow run (`WorkflowRun`). A worker is a thread of the chat that started
     * the run (`parentChatId`), marked: that chat is not told when it stops (it hears once, from the run, when the run ends), the thread limits do not count it, and
     * `thread_list` leaves it out unless asked. The run it belongs to, set when the chat is made and never changed after. Absent on every other chat.
     */
    workflowRunId?: WorkflowRunId;
    /** The number of the call within `workflowRunId` (from 0, in the order the script invoked the calls). Set together with `workflowRunId` and never changed; absent on every other chat. */
    workflowCall?: number;
    /** Set on chats owned by an automation run so later parts can keep them out of the main chat list and open them to the Space. */
    automationRunId?: string;
    /** The automation step id this chat most recently served in `automationRunId`. */
    automationStepId?: string;
    /**
     * The folder of the project the chat works in, set when the chat was made from a folder other than the main one and never changed after. Absent
     * for a chat that follows the main folder, whichever it is. A folder that leaves the project hands its chats back to the main folder: the daemon
     * clears the field, and the chat's next turn starts a new conversation. A thread has its parent's.
     */
    folderId?: FolderId;
    /**
     * The worktree the chat works in, in place of the folder's own checkout (`ChatWorkspace`): chosen when the chat is made and never changed after, shared with
     * the threads below the chat and with its forks. Absent for a chat that works in the folder itself.
     */
    workspace?: ChatWorkspace;
    /**
     * Set on a chat made by `chat.fork`: where its conversation was taken from. `atSeq` is the `seq` of the last item the new chat's stream has from the
     * source (the answer the fork was made at), so what comes after it is the fork's own; the copied items keep the `seq` they had in the source. A fork is no
     * thread (`parentChatId` stays empty) and no child: it lives on when the source is archived or deleted, which leaves `chatId` naming a chat that is gone.
     * Set when the chat is made; it changes only when `chat.edit` cuts into the history the fork inherited (an edited message at or before `atSeq`), which
     * moves `atSeq` back to the item before the edited message (`0` when nothing inherited is left). Absent on every other chat.
     */
    forkedFrom?: { chatId: ChatId; atSeq: number };
    /** When the person archived the chat; absent for a chat in use. An archived chat keeps its runs, tasks and stream, and a message to it brings it back. */
    archivedAt?: number;
    /**
     * Messages the person wrote while the orchestrator worked, waiting for it: the steers first, then the next turns, each part in its own order.
     * Absent when nothing waits.
     */
    queue?: QueuedMessage[];
    /** Why the queue waits for the person (Send now on a message) instead of going out when the orchestrator rests. Absent while it flows, and whenever it is empty. */
    queuePaused?: QueuePause;
    /**
     * What the orchestrator's latest turn changed in the chat's place, when it changed files that git tracks or does not ignore: the daemon's own record, which a turn that
     * changes nothing, one it could not measure and a chat that never ran in a repository leave absent. Set by the daemon when the turn ends and never by a command.
     */
    lastRun?: ChatLastRun;
    /** The durable generation produced when this chat and its descendant work become ready. */
    completion?: ChatCompletion;
    /** The latest reply made while descendant agents or threads were still working. */
    intermediateReply?: ChatCompletion;
    /** Total elapsed timing of the chat's current or latest run cycle across turns, waits, and nested threads. */
    runTiming?: ChatRunTiming;
    /** True while the chat itself has pending coordination (thread notices, autopilot check, unpaused queue, or workflow work) not yet shown by an active run. */
    workPending?: boolean;
    createdAt: number;
    updatedAt: number;
}

/** Elapsed start and end of a chat's run cycle across its tree, including waits. */
export interface ChatRunTiming {
    startedAt: number;
    endedAt?: number;
}

/** A readiness generation; snapshots carry it without implying a new live completion. */
export interface ChatCompletion {
    id: string;
    at: number;
    runId: RunId;
    /** Original turn finish time for a historical completion bootstrapped during upgrade. */
    legacyFinishedAt?: number;
}

/**
 * The two trees of a chat's place that the daemon took around the latest turn of the chat's orchestrator: when it started and when it ended (a temporary index and
 * `git write-tree`, so the repository's own index and refs are untouched). Their difference is the turn's work (`turnScope`, read through `GET .../git/changes`), and the
 * two ids stay valid for as long as git keeps the objects.
 */
export interface ChatLastRun {
    /** The tree of the working directory (tracked and not ignored files) when the turn started. */
    startTree: string;
    /** The tree of the working directory when the turn ended. It differs from `startTree`: a turn that changed no files is not kept. */
    endTree: string;
    /** Number of linear commits made on the branch during the turn, omitted when none or when branches diverged. */
    commitCount?: number;
    /** The last `seq` of the orchestrator's stream when the turn ended: a message of the person after it (a larger `seq`) is a newer turn than this one. */
    seq: number;
    /** When the turn ended, in epoch milliseconds. */
    at: number;
}

/**
 * The worktree a chat works in: a checkout of the chat's folder (`Chat.folderId`, else the main folder) on a branch of its own or one that was there already.
 * Several chats may share one. The git worktree itself is made at the chat's first turn (`Prepare workspace`), so `ready` is false until then.
 */
export interface ChatWorkspace {
    id: WorkspaceId;
    /** The folder of the project it is a checkout of. */
    folderId: FolderId;
    /** Absolute: where the agent's working directory is. */
    path: string;
    /** The branch it was made or picked with, which the agent may since have switched (the branch it has now is `ProjectWorkspaceInfo.branch`). Absent for a worktree on a detached HEAD. */
    branch?: string;
    /** The explicitly chosen comparison branch, shared by chats in this worktree. */
    comparisonBase?: string;
    /** Clowdy made it (under the workspaces folder), so Clowdy may remove it; false for a worktree it merely found. */
    managed: boolean;
    /** The worktree exists and is set up; false until the first turn made it. */
    ready: boolean;
}

/**
 * Where a new chat works: in a new worktree started from `base` (the daemon's worktree start policy when absent) on the branch `<branchPrefix>/<branchName>`
 * (`DEFAULT_BRANCH_PREFIX` when the prefix is absent or empty; the chat's id8 when there is no name, which is what a chat the person starts has), in a worktree that exists, or
 * in the folder's own checkout on `branch` (`main`): the daemon changes the checkout to that branch first, as the Changes sidebar's branch button does (`POST .../git/switch`,
 * with all of its refusals: a tree with any change, an operation under way, a chat working there, a branch another worktree holds) and makes the chat only once that is done, so a
 * refusal leaves no chat behind. A branch the checkout is on already changes nothing. No choice at all is the folder's own checkout as it is, which is what every chat made before
 * `main` existed has. The folder of a worktree is named by its chat's id8 whatever the branch is called.
 */
export type ChatWorkspaceChoice =
    | { mode: 'new'; base?: string; branchPrefix?: string; branchName?: string }
    | { mode: 'existing'; path: string }
    | { mode: 'main'; branch: string };

/** The choices that make a worktree row for the chat (`ChatWorkspace`): `main` is the folder's own checkout, which has none. */
export type ChatWorktreeChoice = Exclude<ChatWorkspaceChoice, { mode: 'main' }>;

/** What the branch of a new worktree starts with when none is chosen: `clowdy/<chat id8>`. */
export const DEFAULT_BRANCH_PREFIX = 'clowdy';

export const MAX_BRANCH_PREFIX_LENGTH = 64;

/** What a branch prefix is as git takes it: the text without the space around it, `DEFAULT_BRANCH_PREFIX` when it holds nothing. */
export const branchPrefixOf = (text: string | undefined): string => text?.trim() || DEFAULT_BRANCH_PREFIX;

/**
 * Why `text` cannot start a branch name (`<prefix>/<chat id8>`), in words for the person, or `undefined` when it can; an empty one is the default prefix and fine.
 * The rules are git's own for a ref name (`git check-ref-format`), a little stricter at the edges: no space, control or invisible character, none of `~ ^ : ? * [ \`,
 * no `..` or `@{`, no empty part between slashes, no part that starts with `.` or ends with `.lock`, and no slash or dot at either end (a slash is added after the
 * prefix). A leading `-` is refused as well: a branch name that starts so would be an option wherever it is handed to git. So are `" < > |`, which git takes but
 * Windows does not take in a file name, and git keeps a branch as a file. The text is read as `branchPrefixOf` reads it.
 */
export function branchPrefixProblem(text: string | undefined): string | undefined {
    const prefix = branchPrefixOf(text);

    if (prefix.length > MAX_BRANCH_PREFIX_LENGTH)
        return `The branch prefix is longer than ${MAX_BRANCH_PREFIX_LENGTH} characters`;

    // `\s` is the spaces, `Cc` the control characters and `Cf` the invisible ones (a zero-width space, a right-to-left override).
    if (/[\s\p{Cc}\p{Cf}]/u.test(prefix)) return 'The branch prefix cannot have a space or a control character';

    if (/[~^:?*[\\"<>|]/.test(prefix)) return 'The branch prefix cannot have any of ~ ^ : ? * [ \\ " < > |';

    if (prefix.includes('..')) return 'The branch prefix cannot have two dots in a row';

    if (prefix.includes('@{')) return 'The branch prefix cannot have @{';

    if (/^[/.-]/.test(prefix)) return 'The branch prefix cannot start with / . or -';

    if (/[/.]$/.test(prefix)) return 'The branch prefix cannot end with / or .';

    if (prefix.includes('//')) return 'The branch prefix cannot have an empty part between slashes';

    const parts = prefix.split('/');

    if (parts.some(part => part.startsWith('.'))) return 'A part of the branch prefix cannot start with a dot';

    return parts.some(part => part.endsWith('.lock')) ? 'A part of the branch prefix cannot end with .lock' : undefined;
}

export const MAX_BRANCH_NAME_LENGTH = 48;

/**
 * Why `text` cannot be the name of a worktree's branch after its prefix (`<prefix>/<name>`), in words for the one who chose it, or `undefined` when it can: lower-case
 * letters and digits with `-`, `_` and `.` between them, none of them at either end, and no more than `MAX_BRANCH_NAME_LENGTH` characters. Narrower than git's own rules
 * on purpose: a name is read in a list of branches and typed in a shell, and one that is made of these is the same on every system.
 */
export function branchNameProblem(text: string): string | undefined {
    if (text === '') return 'The branch name is empty';

    if (text.length > MAX_BRANCH_NAME_LENGTH)
        return `The branch name is longer than ${MAX_BRANCH_NAME_LENGTH} characters`;

    if (!/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/.test(text))
        return 'The branch name takes lower-case letters, digits, -, _ and . only, and starts and ends with a letter or a digit';

    if (text.includes('..') || text.endsWith('.lock'))
        return 'The branch name cannot have two dots in a row or end with .lock';

    // A name Windows keeps for a device (`con`, `nul`, `com1`) cannot be a file there, and git keeps a branch as one.
    return /^(con|prn|aux|nul|com\d|lpt\d)$/.test(text)
        ? 'The branch name cannot be a name Windows keeps for a device, such as con or nul'
        : undefined;
}

/** How a thread ended its turn, as its parent is told. */
export type ThreadOutcome = 'finished' | 'failed' | 'interrupted' | 'moved';

/** What a parent is told of one thread that stopped. Notices of the same thread that the parent has not read yet are merged: the latest wins. */
export interface ThreadNotice {
    textMessage?: MessageDescriptor;
    chatId: ChatId;
    /** The thread's title when it stopped. */
    title: string;
    outcome: ThreadOutcome;
    /** The thread's last words (clipped), or why it failed; absent when it said nothing. */
    text?: string;
    /** Titles of what the thread still has open in the background: its text is then not its final result. */
    background?: string[];
}

/**
 * Why Autopilot wrote to the agent. The words of its message are for the agent, so the app says this in one line instead. Absent in messages of older
 * daemons, and in one the app has no line for.
 */
export type AutopilotReason =
    | { kind: 'tasks'; keys: string[] }
    | { kind: 'merge'; number: number; provider?: 'gitlab' }
    | { kind: 'triage'; number: number; provider?: 'gitlab'; conflicts: boolean; comments: boolean };

/**
 * Where a message came from when the person did not write it. `thread` is a message another thread of the same tree sent (`clowdy thread tell`, or the
 * first message a parent gave when it started the thread); `threadNotice` is what a parent is told when threads below it stop, one entry per thread;
 * `autopilot` is the daemon's own nudge to an orchestrator that stopped with its tasks still open; `workflow` is what the chat that started a workflow run is
 * told, once, when the run ends (`runId` and the workflow's `name`, so the line can be drawn without the run); `ci` is what a chat is told when CI it follows ends
 * (`ChatCiRun`); `event` is what somebody (`by`) wrote in a connected service about what the chat made. With `merged` it tells that a pull request was merged: `state` is how the runs of the merge ended, or `missing` when there is no end of any.
 */
export type MessageSource =
    | { kind: 'thread'; chatId: ChatId; title: string }
    | { kind: 'chat'; chatId: ChatId; title: string }
    | { kind: 'threadNotice'; threads: ThreadNotice[] }
    | { kind: 'autopilot'; reason?: AutopilotReason }
    | { kind: 'workflow'; runId: WorkflowRunId; name: string; state: WorkflowEndState }
    | { kind: 'automation'; runId: string; automationName: string; stepId: string }
    | { kind: 'ci'; title: string; url: string; state: CiEndState; merged?: true }
    | { kind: 'event'; by?: string; title: string; url: string }
    | { kind: 'mcpAuth'; serverName: string };

/**
 * The person who wrote a message in a chat several people write in, which has another owner than them: an automation chat of a Space. Absent where the
 * owner of the chat wrote. It says who the person is and never that somebody else than a person wrote (`MessageSource`).
 */
export interface MessageAuthor {
    userId: string;
    name: string;
}

/** How a message written while the orchestrator works reaches it: `steer` hands it to the turn in flight when the agent can take one, `queue` waits for the next turn. */
export type QueuedMessageMode = 'steer' | 'queue';

/** Why a chat's queue holds: the person pressed Stop, or the turn failed (or the daemon restarted under it). */
export type QueuePause = 'stopped' | 'failed';

/** A request the person made with a button instead of words: `compact` runs the agent's own compact command (`chat.compact`). */
export type QueuedCommand = 'compact';

/** A quoted message's location and the text shown in its reply card. */
export interface ReplyReference {
    chatId: ChatId;
    itemId: string;
    role: 'user' | 'assistant';
    text: string;
}

/**
 * A message waiting for a busy orchestrator. It reaches the agent as the next turn when the orchestrator rests (one message per turn, steers first),
 * or earlier as a steer of the running turn. The stream shows the person's message only from the moment the agent got it.
 */
export interface QueuedMessage {
    id: string;
    mode: QueuedMessageMode;
    /**
     * Set on a compact item (`chat.compact` while the orchestrator worked): always a next turn (`queue`), never a steer, and it runs only once the orchestrator
     * has finished. Its turn is the command alone, with no `user` item; `text` is what the queue shows, `content` the command.
     */
    command?: QueuedCommand;
    /** What the person wrote, as the stream's `user` item will show it; may be empty when files are attached. */
    text: string;
    /** The files of the message. The daemon keeps them for it from the moment it was queued. */
    attachments?: Attachment[];
    annotations?: import('./browserAnnotations').BrowserAnnotation[];
    quotes?: import('./quotes').QuoteReference[];
    /** What the agent is told: the text and, after a blank line, where the files are (as `chat.send` tells it). */
    content: string;
    reply?: ReplyReference;
    handoffs?: { chatId: string; through: string; checkpoint: string }[];
    handoffDoc?: unknown;
    /** Set when another thread wrote it, or it reports threads that stopped (`text` is then a one-line summary): the stream's `user` item carries it. */
    from?: MessageSource;
    /** The person who wrote it, when that is not the owner of the chat. */
    author?: MessageAuthor;
    createdAt: number;
}

/* ---------------------------------- Tasks --------------------------------- */

/** A project's workflow column. Names are free text; `category` is what logic may rely on. */
export interface TaskStatus {
    id: string;
    name: string;
    category: TaskStatusCategory;
}

export type TaskStatusCategory = 'backlog' | 'todo' | 'active' | 'review' | 'done' | 'canceled';

/** A task in one of these categories is finished: it releases the tasks that wait for it and no longer counts as work in flight. */
export const CLOSED_TASK_CATEGORIES: readonly TaskStatusCategory[] = ['done', 'canceled'];

export function isClosedCategory(category: TaskStatusCategory): boolean {
    return CLOSED_TASK_CATEGORIES.includes(category);
}

/**
 * How many levels a tree of tasks may have through the daemon's commands and tools: a root is level 1. It is GitHub's limit, so a tracker imported later
 * fits. The store itself has no limit; moving a task checks the deepest task of its subtree too.
 */
export const MAX_TASK_DEPTH = 8;

/** How many references one task holds. */
export const MAX_TASK_REFERENCES = 50;

/** How long the path of one reference is, at most. */
export const MAX_TASK_REFERENCE_PATH = 1000;

/** Folder ID stored for a shared task output added as a bare relative path. */
export const DEFAULT_TASK_REFERENCE_FOLDER_ID = 'default';

/** How long a URL output or its title is, at most. */
export const MAX_TASK_OUTPUT_URL = 2048;
export const MAX_TASK_OUTPUT_TITLE = 200;

/** Checks that a task output URL is HTTP(S), has a hostname, and embeds no credentials. */
export function isSafeTaskOutputUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        return (
            (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
            Boolean(parsed.hostname) &&
            !parsed.username &&
            !parsed.password
        );
    } catch {
        return false;
    }
}

/**
 * A deliverable or pointer attached to a task (`Outputs`): either a repo-relative file/folder in a Space folder,
 * or an HTTP(S) URL (such as a pull request or external link).
 */
export type TaskReference =
    | {
          kind?: 'file';
          /** The folder of the space that holds it. */
          folderId: FolderId;
          /** Where it is inside the folder: `/`-separated, with no leading slash and no `.` or `..` part; a trailing `/` marks a folder. */
          path: string;
      }
    | {
          kind: 'url';
          /** An HTTP(S) URL (such as a pull request or external link) without embedded credentials. */
          url: string;
          /** Optional display title for the link. */
          title?: string;
      };

export type TaskOutput = TaskReference;

/** How many outputs one chat holds, those of its threads included. Generated images are counted apart, so they never keep a file or a link out: of those the newest ones are listed, as many. */
export const MAX_CHAT_OUTPUTS = 100;

/**
 * A file, folder or link that the work of a chat produced, added by its agent. It is kept on the top-level chat, also when a thread below it added it.
 * A pull request is not one: it is a `ChatPullRequestLink`.
 */
export interface ChatOutput {
    id: string;
    projectId: ProjectId;
    /** The top-level chat that holds it. */
    chatId: ChatId;
    output: TaskOutput;
    /** The thread that added it; absent when the chat did itself. */
    sourceChatId?: ChatId;
    /** The thread's title when the list was read; absent when the thread is gone. */
    sourceTitle?: string;
    createdAt: number;
}

/**
 * An image an agent generated or shared. The stream item's image route (`ROUTES.toolImage`) reads its bytes. It is listed beside the chat's other outputs
 * (`GET .../outputs` answers `{ outputs, images }`; a daemon that does not know images leaves `images` out) and is removed by its `id` in the same way.
 */
export interface ChatImageOutput extends Omit<ChatOutput, 'output'> {
    image: {
        runId: RunId;
        itemId: string;
        imageId: string;
        mimeType: ToolImageMime;
        original?: true;
        /** What was asked for, shortened to one line of at most `MAX_TASK_OUTPUT_TITLE` characters. */
        title: string;
    };
    /** The copy in a folder of the space, when the agent saved one. */
    file?: { folderId: FolderId; path: string };
}

/**
 * The name of the label that says a task is not finished and waits for a decision or input only the person can give. Every project has it: the daemon makes it
 * with the project (a migration gave it to the projects that were there) and the person can recolor it but not rename or delete it, so code finds it by this
 * name and never by its color or its id. Names are unique in a project ignoring case, so `isBlockedLabel` is the one test.
 */
export const BLOCKED_LABEL = 'Blocked';

/** How long a label's name is, at most, once trimmed. */
export const MAX_TASK_LABEL_NAME = 50;

/** The color of the `Blocked` label, a hex color as Linear spells them. */
export const BLOCKED_LABEL_COLOR = '#eb5757';

/** The colors a new label takes in turn when nobody picks one (never the red of `Blocked`); a hex color as Linear spells them. */
export const TASK_LABEL_COLORS: readonly string[] = [
    '#5e6ad2',
    '#26b5ce',
    '#4cb782',
    '#f2c94c',
    '#f2994a',
    '#bb87fc',
    '#bec2c8',
];

/**
 * A label of a project, as in Linear: a stable id, a name that no other label of the project has ignoring case, and a color (`#rrggbb`). A task carries many
 * (`Task.labelIds`) and has none by default. There are no groups. The labels of a project are in its snapshot and follow `task.label.upserted` and
 * `task.label.deleted`.
 */
export interface TaskLabel {
    id: TaskLabelId;
    projectId: ProjectId;
    name: string;
    /** `#rrggbb`, in lower case. */
    color: string;
}

/** The text two names are compared by: labels are unique in a project ignoring case and the whitespace around the name. */
export function labelKey(name: string): string {
    return name.trim().toLowerCase();
}

/** Whether the label is the built-in `Blocked`: not finished, and waiting for the person (`BLOCKED_LABEL`). */
export function isBlockedLabel(label: Pick<TaskLabel, 'name'>): boolean {
    return labelKey(label.name) === labelKey(BLOCKED_LABEL);
}

/** A declared current place, retained even when its chat or checkout disappears. */
export interface TaskLocation {
    id: string;
    taskId: TaskId;
    chatId: ChatId;
    path: string;
    prUrl?: string;
}

/** The single human identity of a Space that still uses the local task store. */
export const LOCAL_TASK_ASSIGNEE_ID = 'local-user';

export type TaskPriority = 'urgent' | 'high' | 'medium' | 'low';
export type TaskEstimate = 'xs' | 's' | 'm' | 'l' | 'xl';

export interface Task {
    priority?: TaskPriority;
    estimate?: TaskEstimate;
    id: TaskId;
    projectId: ProjectId;
    /** Per-project sequence number; `key` is `${taskPrefix}-${number}`. */
    number: number;
    key: string;
    title: string;
    description: string;
    descriptionMessage?: MessageDescriptor;
    statusId: string;
    /** Tasks that must be closed (done or canceled) before this one can start. */
    dependsOn: TaskId[];
    /** The task this one is part of; absent for a root. A task may hold tasks down to `MAX_TASK_DEPTH` levels. */
    parentId?: TaskId;
    /** The files and folders the task points at, in the order they were added; absent when it has none. */
    references?: TaskReference[];
    locations?: TaskLocation[];
    /** The labels the task carries (`TaskLabel.id` of its project), in the order they were put on; absent when it has none. Archiving or closing the task keeps them. */
    labelIds?: TaskLabelId[];
    /** People and AI roles, in the order they were added; absent when there is nobody. */
    assignees?: TaskAssignee[];
    createdBy: Actor;
    createdAt: number;
    updatedAt: number;
    /** When the task entered a closed status (`isClosedCategory`); absent while it is open. Unlike `updatedAt` it does not move with every edit. */
    closedAt?: number;
    /**
     * When the task was archived; absent for a task that is not. An archived task is closed, is not in the project snapshot or in the roll-ups of the board,
     * and is still found by its key or id (a dependency or a mention on it resolves). The tasks archived together, a task and what is inside it, share one
     * `archivedAt`, and restoring the task restores exactly those. A client treats a task with `archivedAt` as off the board.
     */
    archivedAt?: number;
}

export type Actor = { kind: 'user' } | { kind: 'run'; runId: RunId } | { kind: 'provider'; provider: string };

/**
 * A Markdown note on a task, from the person or from a run. Comments are not in the project snapshot (a task may collect any number): a client reads
 * them from `GET /v1/tasks/:id/comments` when it shows a task, and follows `task.comment.upserted` and `task.comment.deleted` after that.
 */
export interface TaskComment {
    id: string;
    taskId: TaskId;
    /** Who wrote it: the person for a command of the app, the run for a comment an agent left. */
    author: Actor;
    /** Markdown, never empty. */
    body: string;
    createdAt: number;
    /** When the body was last changed; absent until it is. */
    editedAt?: number;
}

export type TaskEventField =
    | 'title'
    | 'description'
    | 'status'
    | 'priority'
    | 'estimate'
    | 'assignee'
    | 'parent'
    | 'labels'
    | 'dependencies'
    | 'references';

export type TaskEventKind = 'created' | 'edited' | 'archived' | 'restored';

/** A durable, attributed entry in a task's chronological timeline (creation, field edits, archive/restore). */
export interface TaskEvent {
    id: string;
    taskId: TaskId;
    actor: Actor;
    kind: TaskEventKind;
    /** Which field changed when `kind === 'edited'`. */
    field?: TaskEventField;
    /** Human-readable previous value when applicable (status name, priority, assignee, etc.). */
    from?: string;
    /** Human-readable new value when applicable. */
    to?: string;
    createdAt: number;
}

/**
 * A file a task keeps: the bytes are the daemon's, the task is the owner of the link. Attachments are not on `Task` and not in the project snapshot:
 * a client reads them from `TaskDetail.attachments` and follows `task.attachment.upserted` and `task.attachment.deleted` after that.
 */
export interface TaskAttachment {
    /** `att_…`, the same id space as `Attachment`. */
    id: string;
    taskId: TaskId;
    /** Cleaned as a chat file's name is. */
    name: string;
    mediaType: string;
    size: number;
    /** When the task took the file, epoch ms. */
    createdAt: number;
    /** The person for the app and a person's CLI, the run for an agent. */
    createdBy: Actor;
    /** True when a chat also holds the bytes (a file the person sent in a chat, linked to the task). */
    fromChat?: boolean;
}

/** A chat discusses a task, many-to-many. */
export interface ChatTaskLink {
    chatId: ChatId;
    taskId: TaskId;
}

/* ---------------------------------- Runs ---------------------------------- */

/** `executor` is the role of a native sub-agent's child run; every other run is a chat's orchestrator. */
export type RunRole = 'orchestrator' | 'executor';

/** A run's origin: `native` is a sub-agent that lives inside its parent's engine session. Absent for a chat's orchestrator. */
export type RunOrigin = 'native';

/** What a run is doing, or why it is not. `waiting_*` and `blocked` always carry a reason on the run. */
export type RunStatus =
    | 'queued'
    | 'running'
    | 'waiting_background'
    | 'waiting_user'
    | 'blocked'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'interrupted';

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
    'queued',
    'running',
    'waiting_background',
    'waiting_user',
    'blocked',
];
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled', 'interrupted'];

export function isTerminalRunStatus(status: RunStatus): boolean {
    return TERMINAL_RUN_STATUSES.includes(status);
}

/**
 * Whether a chat's orchestrator in this status takes a message only later, so the message waits in the chat's queue (`Chat.queue`): it works, or waits
 * for an answer, a slot or a reset. One that has finished, or only waits for background work its session keeps open, is at rest and takes a message at once.
 */
export function isBusyRunStatus(status: RunStatus): boolean {
    return !isTerminalRunStatus(status) && status !== 'waiting_background';
}

/**
 * The status a person reads a run by. It is the run's own, except that a run with a question or a request for permission open to the person
 * (`Run.awaitingUser`) reads `waiting_user` while it works or rests for its background work: its session goes on, so the status stays what it was
 * (`waiting_background` leads to no `waiting_user`), and the card is all that says it needs the person. Every place that tells a run that waits for
 * the person from one that does not (a chat's dot, a thread's row, a thread as its parent reads it) goes by this, and logic (what takes a message, what
 * can be stopped) by `status`.
 */
export function shownRunStatus(run: Pick<Run, 'status' | 'awaitingUser'>): RunStatus {
    return run.awaitingUser === true && (run.status === 'running' || run.status === 'waiting_background')
        ? 'waiting_user'
        : run.status;
}

/** Why the run waits, as it reads beside `shownRunStatus`: its own reason, except where the card open to the person overrides a status that says otherwise. */
export function shownRunReason(run: Pick<Run, 'status' | 'awaitingUser' | 'statusReason'>): string | undefined {
    return shownRunStatus(run) === run.status ? run.statusReason : 'Waiting for you';
}

/**
 * Run IDs whose `workPlan` should be included in `ActivitySnapshot`: active runs (`!isTerminalRunStatus`),
 * orchestrator runs whose chat still has pending coordination or active descendant threads/subagents,
 * and orchestrator runs with an unread completion or intermediate reply for the actor.
 */
export function activeWorkPlanRunIds(
    chats: readonly {
        id: string;
        projectId?: string;
        orchestratorRunId?: string | null;
        parentChatId?: string | null;
        archivedAt?: number | null;
        workPending?: boolean | number | null;
        completion?: { id: string; at: number; legacyFinishedAt?: number } | null;
        intermediateReply?: { id: string; at: number } | null;
    }[],
    runs: readonly {
        id: string;
        rootRunId: string;
        parentRunId?: string | null;
        status: RunStatus;
        archivedAt?: number | null;
    }[],
    readStates?: Readonly<Record<string, { since?: number; seen: Readonly<Record<string, string>> }>>
): Set<string> {
    const activeRunIds = new Set<string>();
    const chatById = new Map<string, (typeof chats)[number]>();
    const chatByOrchestrator = new Map<string, (typeof chats)[number]>();
    for (const chat of chats) {
        chatById.set(chat.id, chat);
        if (chat.orchestratorRunId) chatByOrchestrator.set(chat.orchestratorRunId, chat);
    }

    const markWithAncestors = (startChatId: string | undefined, includeSelf: boolean) => {
        let currentId = includeSelf
            ? startChatId
            : startChatId
              ? (chatById.get(startChatId)?.parentChatId ?? undefined)
              : undefined;
        const visited = new Set<string>();
        while (currentId && !visited.has(currentId)) {
            visited.add(currentId);
            const chat = chatById.get(currentId);
            if (!chat) break;
            if (chat.archivedAt == null && chat.orchestratorRunId) activeRunIds.add(chat.orchestratorRunId);
            currentId = chat.parentChatId ?? undefined;
        }
    };

    const isUnreadNotice = (
        projectId: string | undefined,
        targetKey: string,
        notice: { id: string; at: number; legacyFinishedAt?: number } | null | undefined
    ) => {
        if (!notice || !projectId || !readStates) return false;
        const state = readStates[projectId];
        if (!state) return false;
        const seen = state.seen[targetKey];
        if (seen === notice.id) return false;
        if (seen !== undefined) return true;
        return state.since !== undefined && (notice.legacyFinishedAt ?? notice.at) > state.since;
    };

    for (const chat of chats) {
        if (chat.archivedAt != null) continue;
        if (chat.workPending) markWithAncestors(chat.id, true);
        if (
            chat.orchestratorRunId &&
            (isUnreadNotice(chat.projectId, chat.id, chat.completion) ||
                isUnreadNotice(chat.projectId, `reply:${chat.id}`, chat.intermediateReply))
        ) {
            activeRunIds.add(chat.orchestratorRunId);
        }
    }

    for (const run of runs) {
        if (run.archivedAt != null) continue;
        if (!isTerminalRunStatus(run.status)) {
            activeRunIds.add(run.id);
            if (run.parentRunId != null) {
                markWithAncestors(chatByOrchestrator.get(run.rootRunId)?.id, true);
            } else {
                markWithAncestors(chatByOrchestrator.get(run.id)?.id, false);
            }
        }
    }

    return activeRunIds;
}

export interface WorkPlanStep {
    /** Optional stable step identifier when a provider or tool supplies one. */
    id?: string;
    title: string;
    /** Optional present-continuous wording shown while this step is `in_progress` (for example Claude `activeForm`). */
    activeTitle?: string;
    status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
    /** Optional relative importance (ACP `PlanEntryPriority`). */
    priority?: 'high' | 'medium' | 'low';
    /** Optional short detail for the step. */
    description?: string;
}

export interface WorkPlan {
    /** The provider's checklist ID, when it distinguishes checklists within a session. */
    id?: string;
    /** Optional brief note explaining the current plan or update (for example Codex `explanation`). */
    explanation?: string;
    steps: WorkPlanStep[];
}

export interface Run {
    id: RunId;
    projectId: ProjectId;
    /** The run whose engine session this native sub-agent lives in; absent for roots (a chat's orchestrator, a task started by the user). */
    parentRunId?: RunId;
    rootRunId: RunId;
    /** The chat this run answers, for orchestrators started from a chat. */
    chatId?: ChatId;
    role: RunRole;
    /**
     * `native` marks a sub-agent that lives inside its parent's engine session (Claude's `Agent` tool and the like): it
     * has no process, no slot and no tasks of its own. Absent for roots (a chat's orchestrator).
     */
    origin?: RunOrigin;
    /**
     * For a `native` run, the id of the tool call in its parent's stream that started it (the agent's own `Agent` or `Task` call), so the card
     * drawn for that call finds its child. Absent when the engine did not say, and for every other run.
     */
    parentToolCallId?: string;
    /**
     * For a `native` run whose engine session can end it alone: `run.cancel` of this run ends this sub-agent and nothing else, while the parent's
     * session and its other sub-agents go on. Absent when the session cannot (the engine has no such request, or the agent did not offer it for this
     * sub-agent): `run.cancel` of such a run is refused, and only its parent's cancel ends it. Set when the run is made and never changed.
     */
    canStopAlone?: boolean;
    /**
     * When the person put this native sub-agent away (`run.setArchived`): the Agents list leaves it out, as it leaves out an archived chat, and nothing is deleted:
     * its page and stream stay readable, and opening it from the card in its parent's stream brings it back. Only a `native` run that is over has it.
     */
    archivedAt?: number;
    /** Short label: the orchestrator's (`Orchestrator 01`), or a sub-agent's type as its engine names it (`Explore`). */
    name: string;
    /** One line on the current work. */
    summary: string;
    status: RunStatus;
    /** Why it waits: a question, a dependency, a limit, background work. */
    statusReason?: string;
    statusReasonMessage?: MessageDescriptor;
    /** Epoch milliseconds when a usage-limit pause ends, including scheduler jitter. */
    usageLimitUntil?: number;
    engine: EngineId;
    model?: string;
    /** The reasoning level, in the engine's own spelling; absent leaves the engine's own choice. */
    effort?: string;
    fast?: boolean;
    /** The engine's own session id, for resuming. */
    sessionId?: string;
    /** Not filled in: the daemon has no git machinery, agents manage their own worktrees. */
    worktree?: RunWorktree;
    /** Final report on success, error message on failure. */
    result?: string;
    /** A sub-agent's `result` that a snapshot read with `omitResults` left out: `GET /v1/runs/:id/child-results` of its parent has it. */
    hasResult?: boolean;
    error?: string;
    errorMessage?: MessageDescriptor;
    /**
     * Why the last turn of a `failed` run failed, when the agent said, as a stable identifier: `context_too_long` (the conversation no longer fits the
     * model's window, so the chat offers Compact), `not_logged_in`, `usage_limit` and the other codes of the daemon's failure classes. Gone once it works again.
     */
    failureCode?: string;
    /** Tokens and cost the engine reported, summed over the run's turns. */
    usage?: RunUsage;
    /** The context window of the engine's session, as of its latest report (written when it moves by a percent, and when a turn ends). */
    context?: RunContext;
    /**
     * What the agent has open in the background while its session outlives a turn (a command, a sub-agent, a workflow): the engine's latest complete
     * list. Absent when nothing is open, which is how most runs stay.
     */
    background?: BackgroundItem[];
    /** Latest structured checklist reported by the run's own agent while working. */
    workPlan?: WorkPlan;
    /**
     * Set while a question or a request for permission of the run is open to the person, whatever the run's status: a run that works is parked in
     * `waiting_user` for it, but one whose agent asks while the session rests for its background work (a turn the agent started by itself, a sub-agent
     * that goes on) keeps `waiting_background`, and its card is the only sign. Absent when nothing is open, and once the run is over. Read it through
     * `shownRunStatus`.
     */
    awaitingUser?: boolean;
    /** Newest persisted question or permission-request stream sequence while waiting for the person. */
    attentionSeq?: number;
    /** The countdown of the run's open question. Absent when it waits for as long as it takes, and once the person began to answer. */
    autoAnswer?: AutoAnswerCountdown;
    createdAt: number;
    startedAt?: number;
    /** Start of the current or last completed uninterrupted period of work, including waits. Cleared when a finished run is queued again. */
    activeSince?: number;
    finishedAt?: number;
}

/** When a question began to wait and when it answers itself, in epoch ms. */
export interface AutoAnswerCountdown {
    from: number;
    at: number;
}

/** How full the agent's context window was at its latest report, in tokens. Only agents that report it have one, as Claude and Codex do. */
export interface RunContext {
    used: number;
    size: number;
}

/** One thing an agent started in the background, for the person to see that the run is not over. */
export interface BackgroundItem {
    /** The engine's own id of it, stable while it is open: what tells one item from another across snapshots. */
    id: string;
    kind: 'command' | 'subagent' | 'task';
    /** What it is, in a few words: the command, the sub-agent's name, the task's. */
    title: string;
    /**
     * The agent lets the client end this item alone (`run.stopBackground`), leaving the session and everything else it has open running. Set by the engine
     * from what the agent said of the item (an ACP terminal that advertises `terminal/cancel`); absent when it cannot be stopped alone, and for a
     * sub-agent that has a child run (its row stops it through the child run, `Run.canStopAlone`). An item without it is ended only with the run.
     */
    canStopAlone?: boolean;
}

/** Input token breakdown for requests that explicitly report cache reads. */
export interface CacheUsage {
    inputTokens: number;
    readTokens: number;
    writeTokens: number;
}

export interface RunUsage {
    cache?: CacheUsage;
    inputTokens: number;
    outputTokens: number;
    costUsd?: number;
}

export interface RunWorktree {
    path: string;
    branch: string;
    baseCommit: string;
    /** The commit the run ended on, when it committed. */
    headCommit?: string;
}

/** A run works on tasks, many-to-many. */
export interface RunTaskLink {
    runId: RunId;
    taskId: TaskId;
    /** `assigned` runs execute the task; `created` runs created it. */
    relation: 'assigned' | 'created';
}

/**
 * One entry of a run's or a chat's stream, in order. Streaming text updates one `assistant` item in place;
 * a reconnecting client sees the same items, never duplicated fragments.
 */
export interface StreamItem {
    id: string;
    /** The run this belongs to. Chat messages the user typed belong to the chat's orchestrator run. */
    runId: RunId;
    seq: number;
    at: number;
    body: StreamItemBody;
    /**
     * Set (`true`) only on the final answer of a finished turn that the chat's agent can fork the conversation at: the daemon holds the agent's own id of
     * the message as a rewind point, and the agent can cut its session there. Never written as `false`; absent everywhere else, so a client draws Fork
     * where it is set and nowhere it is not.
     */
    canFork?: boolean;
    /**
     * Set (`true`) only on a message of the person's own (a `user` item without `from`) that starts a turn (the first item of the chat, or the first one
     * after a turn that ended at a rewind point) in a chat whose agent can cut its session there: the message may be edited and sent again. A steer
     * inside a running turn, a message another chat wrote and a message that follows a turn from before rewind points were kept are not. Never written as `false`.
     */
    canEdit?: boolean;
}

/** A file the person attached to a message. The daemon keeps the bytes; the agent is told where they are. */
export interface Attachment {
    id: string;
    /** The file name as the person's computer had it, cleaned of path parts. */
    name: string;
    /** IANA media type; `application/octet-stream` when nothing better is known. */
    mediaType: string;
    /** Bytes. */
    size: number;
}

/** Image bytes on an engine event; never included in stream items or events. */
export type ToolImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
export interface ToolImageData {
    mimeType: ToolImageMime;
    data: string;
}
export interface ToolImageRef {
    id: string;
    mimeType: ToolImageMime;
    /** The size of the source raster before display scaling, when recorded with the stream item. */
    dimensions?: { width: number; height: number };
    /** Read from the agent's original file, which can disappear after the preview loads. */
    original?: true;
}
export const MAX_TOOL_IMAGES = 4;
export const MAX_TOOL_IMAGE_BYTES = 4 * 1024 * 1024;
export const SHARE_IMAGE_TOOL = 'chat_share_image';

/** One step of preparing a chat's worktree, in the order they run. */
export interface WorkspaceSetupStep {
    id: string;
    kind: 'fetch' | 'worktree' | 'files' | 'command';
    /** The command line of a `command` step. */
    command?: string;
    /** `skipped`: the setup went on without it (a fetch that failed with an earlier copy to use, or what Continue anyway left out). */
    state: 'pending' | 'running' | 'done' | 'error' | 'skipped';
    startedAt?: number;
    endedAt?: number;
    /** Why it failed; a skipped step that was tried keeps it. */
    error?: string;
    /** The program the shell did not find, as typed (`bun`). */
    missingProgram?: string;
}

export interface WorkspaceSetupProgress {
    steps: WorkspaceSetupStep[];
    /** `chat.retrySetup` takes `skipFailed`: the worktree has its checkout and one of its setup commands failed. */
    canContinue?: true;
}

export type StreamItemBody =
    /** `text` is what the person wrote, and may be empty when files are attached; the line that tells the agent where the files are is not part of it. */
    | {
          kind: 'user';
          text: string;
          reply?: ReplyReference;
          attachments?: Attachment[];
          annotations?: import('./browserAnnotations').BrowserAnnotation[];
          quotes?: import('./quotes').QuoteReference[];
          from?: MessageSource;
          /** The person who wrote it, when that is not the owner of the chat. */
          author?: MessageAuthor;
          handoffs?: { chatId: string; through: string; checkpoint: string }[];
          handoffDoc?: unknown;
      }
    | {
          kind: 'assistant';
          text: string;
          done: boolean;
          /** Ordinary chat text or an explicitly marked progress update. A reply can be an intermediate message. */
          presentation?: 'reply' | 'progress';
      }
    /** A fresh provider session starts at the message after this boundary in the same chat. */
    | { kind: 'session-handoff'; reason: 'provider' | 'idle' | 'compact'; engine: EngineId; providerName: string }
    /**
     * What the agent thought between its other steps, in its own words as it streams (`done` once it moved on to something else), and how long it took
     * (`durationMs`, set with `done`). Not part of the story the agent is told again, and not an answer: it is shown folded, as the work of a turn.
     */
    | { kind: 'reasoning'; text: string; done: boolean; durationMs?: number }
    | {
          kind: 'tool';
          toolCallId: string;
          name: string;
          input: unknown;
          state: ToolState;
          output?: unknown;
          error?: string;
          errorMessage?: MessageDescriptor;
          images?: ToolImageRef[];
          imageError?: string;
          /** The steps of `Prepare workspace` (the `workspace` tool); absent from an older device. `output` has the whole log either way. */
          setup?: WorkspaceSetupProgress;
      }
    /** A system line such as "Background command finished: bun test". */
    | { kind: 'note'; text: string }
    /** A question the run is waiting on (default mode); `answer` is set once the user replied. */
    | {
          kind: 'question';
          questionId: string;
          title: string;
          description?: string;
          options: QuestionOption[];
          recommended?: string;
          /** Questions asked together in one call. Absent on older single-question items, which use `title`/`description`/`options`. */
          questions?: QuestionEntry[];
          /** What the person answered: the option's label or their own words. The line that tells the agent where the files are is not part of it. */
          answer?: string;
          /** The person who answered, when that is not the owner of the chat. */
          answeredBy?: MessageAuthor;
          /** Per-question answers keyed by `QuestionEntry.id` when `questions` is present. */
          answers?: Record<string, QuestionEntryAnswer>;
          /** The daemon accepts a round-level note in `run.answerWithNote` for this card. */
          acceptsNote?: true;
          /** The daemon accepts per-question notes in `answers[id].note` for this card. */
          acceptsQuestionNotes?: true;
          /** An optional comment for the whole question card, with its own files. */
          note?: QuestionNote;
          /** The files the answer carries, shown as the files of a message are. */
          attachments?: Attachment[];
          /** Epoch ms when an unanswered question will auto-answer using recommended options, if untouched. */
          autoAnswerAt?: number;
          /** True when the daemon auto-answered this question after its timeout expired. */
          autoAnswered?: boolean;
          /** Timeout in minutes used for auto-answering this question. */
          autoAnsweredAfterMinutes?: number;
          state?: 'preparing' | 'cancelled' | 'expired' | 'dismissed';
          /** The question survives the agent session and starts a new turn when answered. */
          durable?: boolean;
          /** A continuation containing this answer completed. */
          delivered?: boolean;
          /** The person stopped the continuation before it completed. */
          abandoned?: boolean;
      }
    /**
     * A request of the agent for permission to do something, put to the person (an agent on a preset that asks). The run waits in `waiting_user` while any
     * is `open`. `decisions` are the answers the agent's options allow, by kind; `decision` is set once the person answered (`run.decide`) or Clowdy
     * answered from a grant. `cancelled`: the agent withdrew it or the run was stopped; `expired`: the daemon restarted and the agent is gone.
     */
    | {
          kind: 'approval';
          approvalId: string;
          toolCallId?: string;
          title: string;
          subject: ApprovalSubject;
          decisions: ApprovalDecision[];
          state: ApprovalState;
          decision?: ApprovalDecision;
      }
    /**
     * A durable request to sign in to an HTTP MCP server directly from the chat stream.
     * Stays interactive across turn endings and restarts until OAuth succeeds, then settles
     * to `authorized` and triggers a follow-up turn so the agent loads the server's tools.
     */
    | {
          kind: 'mcp_auth';
          authId: string;
          serverId: string;
          serverName: string;
          url?: string;
          scope: 'space' | 'global';
          projectId?: string;
          spaceName?: string;
          machine?: string;
          state: 'pending' | 'authorized';
          detail?: string;
          authorizedAt?: number;
      }
    | { kind: 'error'; text: string; textMessage?: MessageDescriptor };

/** What an agent asks to do: a command, a change to files, or any other tool. The daemon classifies the request, so a client draws it with no knowledge of the agent. */
export type ApprovalSubject =
    | { kind: 'command'; command: string; cwd?: string }
    | { kind: 'file_change'; paths: string[] }
    | { kind: 'site'; origin: string }
    | { kind: 'tool_use'; tool: string; detail?: string; icon?: 'mcp' };

/** The three answers: once (`allow_once`), for the rest of the run (`allow_always`: Clowdy remembers the request and answers the agent with its one-time allow, so no lasting rule of the agent's is written), no (`reject`, for the agent's `reject_once` and `reject_always`). */
export type ApprovalDecision = 'allow_once' | 'allow_always' | 'reject';

export type ApprovalState = 'open' | 'decided' | 'cancelled' | 'expired';

export type ToolState = 'running' | 'done' | 'error';

/** The `error` of a call that was still running when the person stopped the run, or the daemon stopped: the app reads it as stopped, not failed. */
export const STOPPED_TOOL = 'Stopped before it finished';
export const STOPPED_TOOL_MESSAGE: MessageDescriptor = { key: 'daemon_stopped_tool' };

export interface QuestionOption {
    id: string;
    label: string;
    labelMessage?: MessageDescriptor;
    /** Short description under the label (what this choice means or costs). */
    description?: string;
    descriptionMessage?: MessageDescriptor;
    /** Legacy alias for `description` on older stored items. */
    consequence?: string;
    /** True when the agent recommends this option (supports multiple on multi-select). */
    recommended?: boolean;
    /** What the option would look like: Markdown (including `clowdy-ui`, `clowdy-preview`, Mermaid, code, or legacy ASCII) or a raw HTML fragment. */
    preview?: string;
}

const PREVIEW_FENCE =
    /^\s*(`{3,}|~{3,})[ \t]*clowdy-preview(?:[ \t][^\r\n]*)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*$/i;

/** Extracts the HTML fragment from a raw HTML preview or a standalone `clowdy-preview` fence. */
export function extractHtmlPreview(preview: string): string | undefined {
    const fenced = preview.match(PREVIEW_FENCE);
    if (fenced) {
        const closing = new RegExp(`^[ \\t]*${fenced[1]![0]}{${fenced[1]!.length},}[ \\t]*$`, 'm');
        if (!closing.test(fenced[2]!)) return fenced[2]!;
    }
    if (/^\s*<(?:!--|!doctype\b|[a-z][a-z0-9-]*[\s/>])/i.test(preview)) return preview;
    return undefined;
}

/** An option's preview is an HTML preview when it starts with a tag or wraps one in a standalone `clowdy-preview` fence; anything else is Markdown. */
export function isHtmlPreview(preview: string): boolean {
    return extractHtmlPreview(preview) !== undefined;
}

export interface QuestionEntry {
    id: string;
    /** Optional badge label shown above the question instead of the default `Q1`, `Q2`, ... */
    label?: string;
    prompt: string;
    description?: string;
    descriptionMessage?: MessageDescriptor;
    options: QuestionOption[];
    multiSelect?: boolean;
}

export interface QuestionEntryAnswer {
    answer: string;
    attachments?: Attachment[];
    /** An optional comment for this specific question, with its own files. */
    note?: QuestionNote;
}

export interface QuestionNote {
    text: string;
    attachments?: Attachment[];
}

/* -------------------------------- Workflows ------------------------------- */

/** Where a workflow run stands. The last four are final: a final run is never changed (a resume makes a new run). `interrupted` is a run a restart cut off and did not continue. */
export type WorkflowRunState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

/** The states a run ends in, which is also what the chat that started it is told (`MessageSource`). */
export type WorkflowEndState = Extract<WorkflowRunState, 'succeeded' | 'failed' | 'cancelled' | 'interrupted'>;

/** Where one call stands. `interrupted` is a call a restart found running. */
export type WorkflowCallState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

/** Whether the chat that started a run was told that it ended: `pending` until then, `abandoned` when that chat is gone or archived. */
export type WorkflowNotice = 'pending' | 'delivered' | 'abandoned';

/** One entry of the workflow's `meta.phases`. */
export interface WorkflowPhase {
    title: string;
    detail?: string;
    detailMessage?: MessageDescriptor;
}

/** The limits one run started with, copied from the daemon's configuration when the run was made. */
export interface WorkflowLimits {
    maxConcurrentAgents: number;
    maxAgentCalls: number;
    runTimeoutMs: number;
    callTimeoutMs: number;
    maxRecoveries: number;
}

/**
 * One execution of a workflow script. The script's source is stored with the run but is not part of this type: it can be large, and an agent's prompt is not
 * the person's to read here. A run is removed with the chat that started it (`chat.deleted`; there is no event of its own for that).
 */
export interface WorkflowRun {
    id: WorkflowRunId;
    projectId: ProjectId;
    /** The chat whose agent started the run: it is told when the run ends, and the run is removed with it. */
    originChatId: ChatId;
    /** From the script's `meta`. */
    name: string;
    description: string;
    descriptionMessage?: MessageDescriptor;
    /** The phases the script declared, in order; empty when it declared none. */
    phases: WorkflowPhase[];
    /** The SHA-256 of the script's source, in hex. */
    sourceHash: string;
    /** What the run was started with; absent when it was started without. */
    args?: unknown;
    state: WorkflowRunState;
    /** The phase the script is in now; absent before it names one. */
    phase?: string;
    /** What the script returned, once the run succeeded. Present then even when the script returned nothing (`null`); absent in every other state. */
    result?: unknown;
    /** Why the run failed, or was cut off; absent otherwise. */
    error?: string;
    errorMessage?: MessageDescriptor;
    limits: WorkflowLimits;
    /** The folder the run was started in (an absolute path): where its workers work, and what a resume has to match. */
    folder: string;
    /** The run this one resumed. It may name a run that is gone, as `Chat.forkedFrom` may name a chat that is gone. Absent on a run that started fresh. */
    resumedFrom?: WorkflowRunId;
    /** How many restarts continued this run so far. */
    recoveries: number;
    /** When a stop was asked for, which comes before the run ends; absent when none was. */
    cancelRequestedAt?: number;
    notice: WorkflowNotice;
    createdAt: number;
    /** Absent while the run is queued. */
    startedAt?: number;
    /** Absent until the run is final. */
    finishedAt?: number;
}

/** What a call was asked for and what the daemon made of it: the options of `agent()` after the aliases are folded, and the agent they resolved to. */
export interface WorkflowCallOptions {
    label?: string;
    labelMessage?: MessageDescriptor;
    phase?: string;
    /** The JSON Schema of the result the call asked for. */
    schema?: unknown;
    role?: string;
    engine?: string;
    model?: string;
    effort?: string;
    isolation?: 'worktree';
    /** What a restart does to this call when it finds it unfinished: run it again (`rerun`) or fail it (`fail`). */
    onRestart: 'rerun' | 'fail';
    /** The agent the call runs on, as the daemon resolved it when the call started; absent while it has not. `mode` is the permission mode of the worker. */
    selection?: {
        engine: string;
        model?: string;
        effort?: string;
        mode: string;
        strictModel?: boolean;
        delegationRole?: Chat['delegationRole'];
        profile?: {
            id: string;
            instructions?: string;
            deny?: { categories?: string[]; tools?: string[]; claude?: string[] };
        };
    };
}

/** One `agent()` invocation of a run. A call that is retried has several workers (`chats`). */
export interface WorkflowCall {
    /** The number of the call within its run, from 0, in the order the script invoked them. */
    index: number;
    /** The replay key: the same key at the same number means the same request. */
    key: string;
    /** The call's display name; absent when the script gave none. */
    label?: string;
    labelMessage?: MessageDescriptor;
    phase?: string;
    prompt: string;
    options: WorkflowCallOptions;
    state: WorkflowCallState;
    /** How many workers were started for it. */
    attempts: number;
    /** The worker chats, one per attempt, in the order they were started. */
    chats: ChatId[];
    /** What the call returned once it succeeded (a string, or the value of a structured call); present then even when it is `null`. */
    result?: unknown;
    error?: string;
    errorMessage?: MessageDescriptor;
    /** Set on a call that was not run but copied: the call of an earlier run whose recorded answer it returns. It may name a run that is gone. */
    replayedFrom?: { runId: WorkflowRunId; index: number };
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
}

/** One line the script logged with `log()`. */
export interface WorkflowLogLine {
    /** The number of the line within its run, from 0. */
    seq: number;
    /** The phase the script was in; absent before it named one. */
    phase?: string;
    message: string;
    at: number;
}

/* -------------------------------- Artifacts ------------------------------- */

export type ArtifactKind = 'diff' | 'commit' | 'check' | 'doc' | 'build';

export interface Artifact {
    id: ArtifactId;
    projectId: ProjectId;
    runId?: RunId;
    taskId?: TaskId;
    kind: ArtifactKind;
    title: string;
    /** Kind-specific reference: commit sha and branch, check command and exit code, doc path, build path. */
    ref: Record<string, unknown>;
    createdAt: number;
}

/* -------------------------------- Documents ------------------------------- */

export interface DocNode {
    /** Path relative to the root of its source (`.briefback`, `.clowdy/docs`), `/`-separated. */
    path: string;
    name: string;
    kind: 'file' | 'dir';
    children?: DocNode[];
}

/**
 * One source of documents in a folder of a project (see `DOC_SOURCES`): the Markdown files below a root of the folder, as a tree. `nodes` are relative to `root`, so a
 * document's path in the project folder is `${ root }/${ node.path }`.
 */
export interface DocsSource {
    /** The registry's id for the root. */
    id: string;
    label: string;
    labelMessage?: MessageDescriptor;
    /** The root, relative to the project folder, with `/` separators. */
    root: string;
    nodes: DocNode[];
}

/**
 * The documents of one folder of a project: the sources it has, in the registry's order, each with its Markdown files. A source with no Markdown file is left out, and a
 * folder with none has no sources.
 */
export interface DocsFolder {
    folderId: FolderId;
    sources: DocsSource[];
}

/* ------------------------------ Client state ------------------------------ */

/** Per-actor chat read/unread state for one project. */
export interface ChatReadState {
    /** Baseline timestamp (epoch ms) below which older completions are treated as already seen. */
    since?: number;
    /** Last seen completion generation ID keyed by `<chatId>` or `reply:<chatId>`. */
    seen: Record<string, string>;
}

/** Partial update sent to `PUT /v1/projects/:id/chat-read`. */
export interface ChatReadUpdate {
    /** Sets `since` only when no baseline exists yet for this project and actor. */
    seedSince?: number;
    /** Explicit baseline update (epoch ms). */
    since?: number;
    /** Target keys (`<chatId>` or `reply:<chatId>`) mapped to seen generation IDs to merge. */
    seen?: Record<string, string>;
}

/** A ProseMirror / TipTap JSON node used in synced composer documents. */
export interface SyncedComposerNode {
    type: string;
    attrs?: Record<string, unknown>;
    content?: SyncedComposerNode[];
    marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
    text?: string;
}

/** Root document of a synced composer draft (`type: 'doc'`). */
export interface SyncedComposerDoc extends SyncedComposerNode {
    type: 'doc';
}

/** A quoted message kept on a synced composer or new-chat draft. */
export interface SyncedReplyMessage {
    role: 'user' | 'assistant';
    text: string;
    itemId?: string;
    chatId?: string;
}

/** An uploaded file attached to a synced draft (excludes local upload handles and blob URLs). */
export interface SyncedDraftFile {
    key: string;
    name: string;
    mediaType: string;
    size: number;
    attachment: Attachment;
}

/** Per-actor synced draft for an existing chat (`<chatId>`) or an `ask_user` question (`question:<chatId>:<questionId>...`). */
export interface SyncedComposerDraft {
    key: string;
    projectId: ProjectId;
    chatId: ChatId;
    doc: SyncedComposerDoc;
    files: SyncedDraftFile[];
    reply?: SyncedReplyMessage;
    revision: number;
    updatedAt: number;
}

/** Request body for `PUT /v1/projects/:id/composer-drafts?key=<draftKey>`. */
export interface SyncedComposerDraftInput {
    chatId: ChatId;
    doc: SyncedComposerDoc;
    files: SyncedDraftFile[];
    reply?: SyncedReplyMessage;
}

/** Per-actor synced pre-creation new-chat draft. */
export interface SyncedNewChatDraft {
    id: string;
    projectId: ProjectId;
    folderId: FolderId | null;
    workspace: ChatWorkspaceChoice | null;
    doc: SyncedComposerDoc;
    files: SyncedDraftFile[];
    attachments: Attachment[];
    reply?: SyncedReplyMessage;
    engine?: EngineId;
    model?: string;
    effort?: string;
    fast?: boolean;
    taskId?: TaskId;
    revision: number;
    updatedAt: number;
}

/** Request body for `PUT /v1/projects/:id/new-chat-drafts/:draftId`. */
export interface SyncedNewChatDraftInput {
    folderId: FolderId | null;
    workspace: ChatWorkspaceChoice | null;
    doc: SyncedComposerDoc;
    files: SyncedDraftFile[];
    attachments: Attachment[];
    reply?: SyncedReplyMessage;
    engine?: EngineId;
    model?: string;
    effort?: string;
    fast?: boolean;
    taskId?: TaskId;
}

/** Per-actor sidebar worktree and root chat order for one project. */
export interface ProjectUiOrder {
    worktreeOrder: string[];
    worktreeCreations: Record<string, { time: number; chatId: ChatId }>;
    worktreeMoves: string[];
    chatOrder: ChatId[];
    revision: number;
    updatedAt: number;
}

/** Request body for `PUT /v1/projects/:id/ui-order`. */
export interface ProjectUiOrderInput {
    worktreeOrder: string[];
    worktreeCreations: Record<string, { time: number; chatId: ChatId }>;
    worktreeMoves: string[];
    chatOrder: ChatId[];
}

/** One worktree's display name and its known path aliases. An empty name records a clear. */
export interface WorktreeName {
    keys: string[];
    name: string;
    /** Revision of the last explicit rename or clear. */
    editedRevision?: number;
}

/** Per-actor worktree names for one project. */
export interface WorktreeNamesDocument {
    names: WorktreeName[];
    revision: number;
}

/** Omit a name to extend existing aliases. An empty name clears the saved name. */
export interface WorktreeNamesUpdate {
    names: { keys: string[]; name?: string }[];
}
