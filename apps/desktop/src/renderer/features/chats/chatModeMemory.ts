import {
    type AutopilotLevel,
    type AutopilotPolicy,
    applyAutopilotPreset,
    autopilotPolicySchema,
    type ChatMode,
    defaultAutopilotPolicy,
    normalizeAutopilotPolicy,
} from '@clowdy/protocol';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const STORAGE_KEY = 'clowdy:chat-mode';
const POLICY_STORAGE_KEY = 'clowdy:autopilot-policy';
const CUSTOM_POLICY_STORAGE_KEY = 'clowdy:autopilot-custom-preset';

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

export function readCustomAutopilotPreset(
    storage: KeyValueStorage | undefined = browserStorage()
): AutopilotPolicy | undefined {
    const raw = readStored(storage, CUSTOM_POLICY_STORAGE_KEY);
    if (typeof raw !== 'string' || !raw) return undefined;
    try {
        const parsed = autopilotPolicySchema.safeParse(JSON.parse(raw));
        if (!parsed.success) return undefined;
        const normalized = normalizeAutopilotPolicy(parsed.data);
        return normalized ? { ...normalized, level: 'custom', lastActiveLevel: 'custom' } : undefined;
    } catch {
        return undefined;
    }
}

export function writeCustomAutopilotPreset(
    policy: AutopilotPolicy,
    storage: KeyValueStorage | undefined = browserStorage()
): void {
    const normalized = normalizeAutopilotPolicy({
        ...policy,
        level: 'custom',
        lastActiveLevel: 'custom',
    });
    if (normalized) {
        writeStored(
            storage,
            CUSTOM_POLICY_STORAGE_KEY,
            JSON.stringify({ ...normalized, level: 'custom', lastActiveLevel: 'custom' })
        );
    }
}

export function readRememberedAutopilotPolicy(
    storage: KeyValueStorage | undefined = browserStorage()
): AutopilotPolicy | undefined {
    const raw = readStored(storage, POLICY_STORAGE_KEY);
    if (typeof raw !== 'string' || !raw) return undefined;
    try {
        const parsed = autopilotPolicySchema.safeParse(JSON.parse(raw));
        return parsed.success ? normalizeAutopilotPolicy(parsed.data) : undefined;
    } catch {
        return undefined;
    }
}

export function writeRememberedAutopilotPolicy(
    policy: AutopilotPolicy,
    storage: KeyValueStorage | undefined = browserStorage()
): void {
    writeStored(storage, POLICY_STORAGE_KEY, JSON.stringify(policy));
    writeRememberedMode(policy.level === 'off' ? 'default' : 'autopilot', storage);
    if (policy.level === 'custom') {
        writeCustomAutopilotPreset(policy, storage);
    }
}

export function startingAutopilotPolicy(
    preferredMode: ChatMode | undefined,
    preferredLevel: AutopilotLevel | undefined,
    rememberedPolicy: AutopilotPolicy | undefined,
    rememberedMode?: ChatMode,
    customPreset?: AutopilotPolicy
): AutopilotPolicy {
    if (preferredLevel === 'custom') {
        return applyAutopilotPreset(
            defaultAutopilotPolicy('custom'),
            'custom',
            customPreset ?? readCustomAutopilotPreset()
        );
    }
    if (preferredLevel !== undefined) return defaultAutopilotPolicy(preferredLevel);
    if (preferredMode !== undefined) return defaultAutopilotPolicy(preferredMode === 'default' ? 'off' : 'safe');
    if (rememberedPolicy !== undefined) return rememberedPolicy;
    return defaultAutopilotPolicy(rememberedMode === 'default' ? 'off' : 'safe');
}
