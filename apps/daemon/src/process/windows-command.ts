import { windowsPowerShell } from './powershell';

/** Start a PowerShell script through PowerShell, with its arguments kept as an array. */
export function windowsScriptCommand(command: string, args: string[], platform = process.platform, env = process.env) {
    if (platform !== 'win32' || !/\.ps1$/i.test(command)) return { command, args, env };
    const shell = windowsPowerShell(env.SystemRoot);
    return shell ? { command: shell, args: ['-NoProfile', '-File', command, ...args], env } : { command, args, env };
}
