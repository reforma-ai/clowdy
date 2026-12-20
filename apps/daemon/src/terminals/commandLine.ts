import { unavailable } from '../errors';

import type { Shell } from './shell';

/** How a shell reads a line: `sh`, `bash`, `zsh`, `fish` and the like quote with single quotes, PowerShell likewise but doubles its own, `cmd.exe` has double quotes only. */
export type ShellFamily = 'posix' | 'powershell' | 'cmd';

export function shellFamily(shell: Shell): ShellFamily {
    return /^(pwsh|powershell)$/i.test(shell.name) ? 'powershell' : /^cmd$/i.test(shell.name) ? 'cmd' : 'posix';
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: a control character in a line typed into a shell would end it or start another
const CONTROL = /[\u0000-\u001F\u007F]/;
/** What needs no quoting in any of the three shells. */
const PLAIN = /^[A-Za-z0-9_@+=:,./\\-]+$/;

/** zsh expands a word that starts with `=` (`=ls` becomes the path of `ls`), so such a word is quoted. */
const posixWord = (word: string) =>
    PLAIN.test(word) && !word.includes('\\') && !word.startsWith('=') ? word : `'${word.replaceAll("'", "'\\''")}'`;
// PowerShell treats an unquoted leading @ as splatting, even when the rest is a plain name.
const powershellWord = (word: string) =>
    PLAIN.test(word) && !word.startsWith('@') ? word : `'${word.replaceAll("'", "''")}'`;

/** `cmd.exe` expands `%name%` inside double quotes and has no way to write a double quote inside them: a word with either cannot be typed safely. */
function cmdWord(word: string): string {
    if (word.includes('"') || word.includes('%')) {
        throw unavailable(`${word} cannot be typed into the Command Prompt: it has a quote or a percent sign`);
    }

    return PLAIN.test(word) ? word : `"${word}"`;
}

/**
 * The line that runs `program` with `args` in the person's shell, quoted for that shell and without the Enter, ending the terminal with the program: what the person would
 * type, so it shows on the screen as theirs, and the terminal ends when the program does (the card then reads the sign-in again).
 * - posix shells: `exec <program> <args>`, which replaces the shell with the program.
 * - PowerShell: `& <program> <args>; exit` (untested on a Windows host).
 * - `cmd.exe`: `"<program>" <args> & exit` (untested on a Windows host); a word with a quote or a percent sign is refused.
 * A control character anywhere (a newline in a path would type a second line) refuses the line.
 */
export function typedCommand(shell: Shell, program: string, args: readonly string[] = []): string {
    const words = [program, ...args];

    if (words.some(word => CONTROL.test(word))) {
        throw unavailable('The program or its arguments have a control character, which cannot be typed into a shell');
    }

    switch (shellFamily(shell)) {
        case 'powershell':
            return `& ${[powershellWord(program), ...args.map(powershellWord)].join(' ')}; exit`;
        case 'cmd':
            return `${[cmdWord(program), ...args.map(cmdWord)].join(' ')} & exit`;
        default:
            return `exec ${words.map(posixWord).join(' ')}`;
    }
}
