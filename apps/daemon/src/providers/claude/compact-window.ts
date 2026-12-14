import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

type Env = Readonly<Record<string, string | undefined>>;

interface Settings {
    autoCompactWindow?: unknown;
    autoCompactEnabled?: boolean;
    modelSettings?: Record<string, { autoCompactWindow?: unknown }>;
    env?: Env;
}

const WINDOW = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';

const windowOf = (value: unknown): number | 'auto' | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 100_000
        ? value
        : value === 'auto'
          ? value
          : undefined;

function envWindow(value: string | undefined): number | undefined {
    const match = typeof value === 'string' && /^([0-9]+)([km]?)$/i.exec(value.trim());
    if (!match) return undefined;

    const suffix = match[2]?.toLowerCase();
    const tokens = Number(match[1]) * (suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1);
    return Number.isSafeInteger(tokens) ? Math.max(100_000, tokens) : undefined;
}

async function settingsAt(path: string): Promise<Settings> {
    try {
        return JSON.parse(await readFile(path, 'utf8')) ?? {};
    } catch {
        return {};
    }
}

/** The explicit auto-compact window saved by Claude Code, including per-model choices made with `/autocompact`. */
export async function readClaudeCompactWindow(cwd: string, env: Env): Promise<(model?: string) => number | undefined> {
    const config = env.CLAUDE_CONFIG_DIR ? resolve(cwd, env.CLAUDE_CONFIG_DIR) : join(homedir(), '.claude');
    const managed =
        process.platform === 'darwin'
            ? '/Library/Application Support/ClaudeCode'
            : process.platform === 'win32'
              ? join(env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode')
              : '/etc/claude-code';
    const settings = await Promise.all([
        settingsAt(join(managed, 'managed-settings.json')),
        settingsAt(join(cwd, '.claude/settings.local.json')),
        settingsAt(join(cwd, '.claude/settings.json')),
        settingsAt(join(config, 'settings.json')),
    ]);
    const configuredEnv = (key: string) =>
        settings.find(scope => typeof scope.env?.[key] === 'string')?.env?.[key] ?? env[key];
    const disabled =
        configuredEnv('DISABLE_AUTO_COMPACT') === '1' ||
        configuredEnv('DISABLE_COMPACT') === '1' ||
        settings.find(scope => typeof scope.autoCompactEnabled === 'boolean')?.autoCompactEnabled === false;
    const fromEnv = envWindow(configuredEnv(WINDOW));

    return model => {
        if (disabled) return undefined;
        if (fromEnv !== undefined) return fromEnv;

        for (const scope of settings) {
            const perModel = model
                ? (scope.modelSettings?.[model]?.autoCompactWindow ??
                  scope.modelSettings?.[model.replace(/\[1m\]$/i, '')]?.autoCompactWindow)
                : undefined;
            const window = windowOf(perModel) ?? windowOf(scope.autoCompactWindow);
            if (window !== undefined) return window === 'auto' ? undefined : window;
        }

        return undefined;
    };
}
