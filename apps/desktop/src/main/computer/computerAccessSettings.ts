import { readFileSync, renameSync, writeFileSync } from 'node:fs';

import type { ComputerAccessSettings, ComputerAppPermission } from '../../shared/computerAccess';

export function computerAppPermission(input: unknown): ComputerAppPermission | undefined {
    if (!input || typeof input !== 'object') return;
    const { id, name } = input as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,249}$/.test(id) || typeof name !== 'string') return;
    return {
        id,
        name:
            name
                .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
                .trim()
                .slice(0, 150) || id,
    };
}

/** The app's machine-local settings. Only Electron main can change them via the trusted bridge. */
export class ComputerAccessStore {
    private value: ComputerAccessSettings = { enabled: true, alwaysAllowed: [] };

    constructor(private readonly file?: string) {
        if (!file) return;
        try {
            const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<ComputerAccessSettings>;
            this.value = {
                enabled: value.enabled === true,
                alwaysAllowed: Array.isArray(value.alwaysAllowed)
                    ? value.alwaysAllowed.flatMap(item => computerAppPermission(item) ?? [])
                    : [],
            };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.value.enabled = false;
        }
    }

    get settings(): ComputerAccessSettings {
        return this.value;
    }

    save(settings: ComputerAccessSettings): void {
        if (this.file) {
            const temp = `${this.file}.tmp`;
            writeFileSync(temp, JSON.stringify(settings), { mode: 0o600 });
            renameSync(temp, this.file);
        }
        this.value = settings;
    }
}
