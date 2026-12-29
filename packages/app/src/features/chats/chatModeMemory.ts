import {
    type AutopilotLevel,
    type AutopilotLevelProfiles,
    type AutopilotPolicy,
    type AutopilotPreferences,
    applyAutopilotLevel,
    autopilotLevelProfilesSchema,
    autopilotPolicySchema,
    type ChatMode,
    defaultAutopilotPolicy,
    normalizeAutopilotPolicy,
    resolveAutopilotTriage,
} from '@clowdy/protocol';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const STORAGE_KEY = 'clowdy:chat-mode';
const POLICY_STORAGE_KEY = 'clowdy:autopilot-policy';
const PROFILES_STORAGE_KEY = 'clowdy:autopilot-profiles';

const MODES: readonly ChatMode[] = ['autopilot', 'default'];

/** The mode the person last picked on this machine, so a new chat can start where the last one left off. Nothing when none was picked or what is stored is not a mode. */
export function readRememberedMode(storage: KeyValueStorage | undefined = browserStorage()): ChatMode | undefined {
    const stored = readStored(storage, STORAGE_KEY);

    return MODES.find(mode => mode === stored);
}

export function writeRememberedMode(mode: ChatMode, storage: KeyValueStorage | undefined = browserStorage()): void {
    writeStored(storage, STORAGE_KEY, mode);
}

/** The mode a new chat starts in: the preferred initial mode, else the one last picked, else Copilot (`autopilot`). */
export function startingMode(preferredMode: ChatMode | undefined, remembered: ChatMode | undefined): ChatMode {
    return preferredMode ?? remembered ?? 'autopilot';
}

function isLegacyPolicyCandidate(value: unknown): value is AutopilotPolicy {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Record<string, unknown>;
    return (
        candidate.level === 'custom' ||
        candidate.lastActiveLevel === 'custom' ||
        (typeof candidate.delivery === 'object' &&
            candidate.delivery !== null &&
            (candidate.delivery as Record<string, unknown>).mode === 'push')
    );
}

function normalizePreferences(preferences: AutopilotPreferences): AutopilotPreferences {
    return {
        ...(preferences.permissions !== undefined && { permissions: preferences.permissions }),
        grill: preferences.grill,
        ...(preferences.grillTimeoutMinutes !== undefined && {
            grillTimeoutMinutes: preferences.grillTimeoutMinutes,
        }),
        ...(preferences.continueTasks !== undefined && { continueTasks: preferences.continueTasks }),
        ...(preferences.ciWake !== undefined && { ciWake: preferences.ciWake }),
        tests: preferences.tests ?? true,
        review: { ...preferences.review },
        delivery: {
            mode: preferences.delivery.mode,
            triage: resolveAutopilotTriage(preferences.delivery.triage),
        },
    };
}

export function readAutopilotProfiles(
    storage: KeyValueStorage | undefined = browserStorage()
): Partial<AutopilotLevelProfiles> {
    const raw = readStored(storage, PROFILES_STORAGE_KEY);
    if (raw === undefined) return {};
    try {
        const rawObj: unknown = typeof raw === 'string' ? (raw ? JSON.parse(raw) : undefined) : raw;
        const parsed = autopilotLevelProfilesSchema.safeParse(rawObj);
        if (!parsed.success) return {};
        const profiles: Partial<AutopilotLevelProfiles> = {};
        for (const level of ['off', 'safe', 'full'] as const) {
            const entry = parsed.data[level];
            if (entry) profiles[level] = normalizePreferences(entry);
        }
        return profiles;
    } catch {
        return {};
    }
}

export function writeAutopilotProfiles(
    profiles: Partial<AutopilotLevelProfiles>,
    storage: KeyValueStorage | undefined = browserStorage()
): void {
    const next: Partial<AutopilotLevelProfiles> = {};
    for (const level of ['off', 'safe', 'full'] as const) {
        const entry = profiles[level];
        if (entry) next[level] = normalizePreferences(entry);
    }
    writeStored(storage, PROFILES_STORAGE_KEY, next);
}

export function writeAutopilotProfile(
    level: AutopilotLevel,
    preferences: AutopilotPreferences,
    storage: KeyValueStorage | undefined = browserStorage()
): void {
    const current = readAutopilotProfiles(storage);
    writeAutopilotProfiles(
        {
            ...current,
            [level]: preferences,
        },
        storage
    );
}

export function readRememberedAutopilotPolicy(
    storage: KeyValueStorage | undefined = browserStorage()
): AutopilotPolicy | undefined {
    const raw = readStored(storage, POLICY_STORAGE_KEY);
    if (raw === undefined) return undefined;
    try {
        const rawObj: unknown = typeof raw === 'string' ? (raw ? JSON.parse(raw) : undefined) : raw;
        const parsed = autopilotPolicySchema.safeParse(rawObj);
        if (parsed.success) return normalizeAutopilotPolicy(parsed.data);
        // Migrate legacy `'custom'` or `'push'` entries stored before the 3-stop model.
        if (isLegacyPolicyCandidate(rawObj)) {
            const migrated = normalizeAutopilotPolicy(rawObj);
            const verified = migrated ? autopilotPolicySchema.safeParse(migrated) : undefined;
            return verified?.success ? verified.data : undefined;
        }
        return undefined;
    } catch {
        return undefined;
    }
}

export function writeRememberedAutopilotPolicy(
    policy: AutopilotPolicy,
    storage: KeyValueStorage | undefined = browserStorage()
): void {
    writeStored(storage, POLICY_STORAGE_KEY, policy);
    writeRememberedMode(policy.level === 'off' ? 'default' : 'autopilot', storage);
}

export function startingAutopilotPolicy(
    preferredMode: ChatMode | undefined,
    preferredLevel: AutopilotLevel | undefined,
    rememberedPolicy: AutopilotPolicy | undefined,
    rememberedMode?: ChatMode,
    savedProfiles?: Partial<AutopilotLevelProfiles>
): AutopilotPolicy {
    const level: AutopilotLevel =
        preferredLevel !== undefined
            ? preferredLevel
            : preferredMode !== undefined
              ? preferredMode === 'default'
                  ? 'off'
                  : 'safe'
              : rememberedPolicy !== undefined
                ? rememberedPolicy.level
                : rememberedMode === 'default'
                  ? 'off'
                  : 'safe';

    const explicitChoice = preferredLevel !== undefined || preferredMode !== undefined;
    const lastActiveLevel =
        level === 'off' ? (explicitChoice ? 'safe' : (rememberedPolicy?.lastActiveLevel ?? 'safe')) : level;
    return applyAutopilotLevel({ ...defaultAutopilotPolicy(level), lastActiveLevel }, level, savedProfiles);
}
