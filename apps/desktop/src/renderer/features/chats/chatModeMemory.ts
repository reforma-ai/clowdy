import {
    type AutopilotLevel,
    type AutopilotPolicy,
    autopilotPolicySchema,
    type ChatMode,
    defaultAutopilotPolicy,
    normalizeAutopilotPolicy,
} from '@clowdy/protocol';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const STORAGE_KEY = 'clowdy:chat-mode';
const POLICY_STORAGE_KEY = 'clowdy:autopilot-policy';

const MODES: readonly ChatMode[] = ['autopilot', 'default'];

/** The mode the person last picked on this machine, so a new chat can start where the last one left off. Nothing when none was picked or what is stored is not a mode. */
export function readRememberedMode(storage: KeyValueStorage | undefined = browserStorage()): ChatMode | undefined {
    const stored = readStored(storage, STORAGE_KEY);

    return MODES.find(mode => mode === stored);
}

export function writeRememberedMode(mode: ChatMode, storage: KeyValueStorage | undefined = browserStorage()): void {
    writeStored(storage, STORAGE_KEY, mode);
}

/** The mode a new chat starts in: the preferred initial mode, else the one last picked, else Autopilot on (`autopilot`). */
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
    rememberedMode?: ChatMode
): AutopilotPolicy {
    if (preferredLevel !== undefined) return defaultAutopilotPolicy(preferredLevel);
    if (preferredMode !== undefined) return defaultAutopilotPolicy(preferredMode === 'default' ? 'off' : 'safe');
    if (rememberedPolicy !== undefined) return rememberedPolicy;
    return defaultAutopilotPolicy(rememberedMode === 'default' ? 'off' : 'safe');
}
