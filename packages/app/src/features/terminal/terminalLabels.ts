import type { TerminalInfo } from '@clowdy/protocol';

/**
 * What a terminal's tab says: the name of the preview server it runs, else the shell's name, numbered among the others of the same name when there are several (`zsh`, `zsh 2`). A server's
 * terminal is called by the server because every shell has the same name, and the person looks for `buzz-api`, not for `zsh`.
 */
export function terminalLabels(terminals: ReadonlyArray<Pick<TerminalInfo, 'shell' | 'server'>>): string[] {
    const names = terminals.map(({ shell, server }) => server ?? shell);
    const seen = new Map<string, number>();

    return names.map(name => {
        const number = (seen.get(name) ?? 0) + 1;

        seen.set(name, number);

        return number === 1 ? name : `${name} ${number}`;
    });
}
