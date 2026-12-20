import { parseShellCommand, type ShellCommandSpec } from '../shellCommand';

const EXECUTABLE =
    /^(?:clowdy(?:\.exe)?|"\$CLOWDY_CLI"|'\$CLOWDY_CLI'|(?:\/|[A-Za-z]:[\\/])\S*[/\\]clowdy(?:\.exe)?)(?=\s|$)/i;

function isClowdyExecutable(token: string): boolean {
    return (
        /^(?:clowdy(?:\.exe)?|\$CLOWDY_CLI|"\$CLOWDY_CLI"|'\$CLOWDY_CLI')$/i.test(token) ||
        /^(?:\/|[A-Za-z]:[\\/]).*[/\\]clowdy(?:\.exe)?$/i.test(token)
    );
}

const CLOWDY_SPEC: ShellCommandSpec = {
    name: 'clowdy',
    prefix: EXECUTABLE,
    matchVector: command => (isClowdyExecutable(command[0] ?? '') ? ['clowdy', ...command.slice(1)] : undefined),
    allowsFileHeredoc: argv => argv.some((arg, index) => /^--[^=]+-file$/.test(arg) && argv[index + 1] === '-'),
};

/** A shell string, or an argument vector whose boundaries the provider already split. */
export function commandArgv(command: string | readonly string[]): string[] | undefined {
    return parseShellCommand(command, CLOWDY_SPEC);
}
