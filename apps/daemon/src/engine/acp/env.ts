import { existsSync } from 'node:fs';
import { delimiter, dirname, isAbsolute } from 'node:path';

import { inheritedEnv } from '../../process/env';
import { sdkVariables } from '../../tools/paths';

import type { Shim } from '../../cli/shim';
import type { CliAccess } from './bridge';

type Env = Record<string, string | undefined>;

/** Make the bundled binary available to agents without changing the user's shell. */
export function withRtk(env: Record<string, string>, binary: string | undefined): Record<string, string> {
    if (!binary || !isAbsolute(binary) || !existsSync(binary)) return env;
    const dir = dirname(binary);
    return { ...env, PATH: env.PATH ? `${dir}${delimiter}${env.PATH}` : dir };
}

export interface AgentEnvInput {
    /** The daemon's own environment. */
    daemonEnv: Env;
    /** The search path the agent gets: the login shell's, so what the user installed is found. */
    path: string;
    /** Variables that must not reach this process: the secret names kept from a script of the internet. An agent's own environment is never scrubbed. */
    scrub?: RegExp[];
    /** Variables the agent is always started with, after the rest. */
    set?: Record<string, string>;
}

/**
 * The environment of an agent process: the user's own (home folder, keychain access, proxies, the agent's own config
 * variables all pass, because the point is to use what the user has installed and logged in), minus the daemon's secrets. It names the SDKs in their
 * default folders (`ANDROID_HOME`), as a terminal's does, so a build an agent starts finds them.
 */
export function buildAgentEnv({ daemonEnv, path, scrub = [], set = {} }: AgentEnvInput): Record<string, string> {
    const env = Object.fromEntries(
        Object.entries(inheritedEnv(daemonEnv)).filter(
            ([name]) => !/^path$/i.test(name) && !scrub.some(pattern => pattern.test(name))
        )
    );

    const home = process.platform === 'win32' ? env.USERPROFILE : env.HOME;
    const sdks = home ? sdkVariables({ ...env, PATH: path }, home) : {};

    return { ...env, ...sdks, PATH: path, ...set };
}

/**
 * The environment of an agent process whose session has shell commands (`clowdy`, see `cli/clowdy.ts`), after `buildAgentEnv`: where the CLI reaches
 * the daemon, the session's credential, the command's absolute path, and its folder first on `PATH`. The names carry no `KEY`, `TOKEN` or `SECRET`,
 * which Codex's default filter of a shell command's environment drops. Without commands or without a shim the environment stays as it is.
 */
export function withCli(
    env: Record<string, string>,
    cli: CliAccess | undefined,
    shim: Shim | undefined,
    agentId: string
): Record<string, string> {
    const hasSudoBridge = Boolean(env.CLOWDY_SUDO_URL && env.CLOWDY_SUDO_AUTH);
    if (!shim || (!cli && !hasSudoBridge)) {
        return env;
    }

    const next: Record<string, string> = {
        ...env,
        ...(cli && {
            CLOWDY_CLI_URL: cli.url,
            CLOWDY_CLI_AUTH: cli.auth,
        }),
        CLOWDY_CLI: shim.command,
        PATH: env.PATH ? `${shim.dir}${delimiter}${env.PATH}` : shim.dir,
    };

    if (agentId === 'codex') {
        // Discovery already includes the login-shell PATH. Running startup scripts again can put system Git ahead of the shim.
        try {
            const config: unknown = JSON.parse(env.CODEX_CONFIG?.trim() || '{}');
            if (config && typeof config === 'object' && !Array.isArray(config)) {
                next.CODEX_CONFIG = JSON.stringify({ ...config, allow_login_shell: false });
            }
        } catch {
            // Leave malformed user configuration for the adapter to handle.
        }
    }

    return next;
}
