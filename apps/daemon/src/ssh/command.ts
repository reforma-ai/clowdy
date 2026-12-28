import { readdir, readFile } from 'node:fs/promises';

const MAX_COMMAND_CHARS = 500;
/** The options of `ssh` that take a value, which may be the next argument. */
const WITH_VALUE = new Set('BbcDEeFIiJLlmOoPpQRSWw');

export interface SshCommand {
    command: string;
    /** The server as it was typed: a name of the SSH configuration, a host name or an address. */
    host?: string;
}

/** What an `ssh` was started with, for the person to read. It is what the program was told, so it may name a server under any name. */
export function describeSshCommand(args: readonly string[]): SshCommand {
    const command = args
        .join(' ')
        .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
        .trim()
        .slice(0, MAX_COMMAND_CHARS);
    let destination: string | undefined;
    for (let i = 1; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === '--') {
            destination = args[i + 1];
            break;
        }
        if (!arg.startsWith('-') || arg === '-') {
            destination = arg;
            break;
        }
        const valued = [...arg.slice(1)].findIndex(letter => WITH_VALUE.has(letter));
        if (valued >= 0 && valued === arg.length - 2) i++;
    }
    const host = destination
        ?.replace(/^ssh:\/\//, '')
        .replace(/^.*@/, '')
        .replace(/^\[([^\]]+)\].*$/, '$1');
    const plain = destination?.startsWith('ssh://') ? host?.replace(/[:/].*$/, '') : host;
    return { command, ...(plain && /^[\w.:%-]{1,255}$/.test(plain) && { host: plain }) };
}

/**
 * The `ssh` that has `socket` as its agent, found through `/proc`. Nothing when there is none or more than one: the wrong command in a dialog is worse than
 * none. Linux only.
 */
export async function sshCommandOf(socket: string, proc = '/proc'): Promise<SshCommand | undefined> {
    const wanted = `SSH_AUTH_SOCK=${socket}`;
    let pids: string[];
    try {
        pids = (await readdir(proc)).filter(name => /^\d+$/.test(name));
    } catch {
        return undefined;
    }
    const found = await Promise.all(
        pids.map(async pid => {
            try {
                if ((await readFile(`${proc}/${pid}/comm`, 'utf8')).trim() !== 'ssh') return undefined;
                const [environ, cmdline] = await Promise.all([
                    readFile(`${proc}/${pid}/environ`, 'utf8'),
                    readFile(`${proc}/${pid}/cmdline`, 'utf8'),
                ]);
                return environ.split('\0').includes(wanted) ? cmdline.replace(/\0$/, '').split('\0') : undefined;
            } catch {
                // Ended while it was read, or another account's.
                return undefined;
            }
        })
    );
    const commands = found.filter(args => args !== undefined);
    return commands.length === 1 ? describeSshCommand(commands[0]!) : undefined;
}
