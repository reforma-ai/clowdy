import type { TerminalId } from '@clowdy/protocol';
import type { TerminalStream } from '../../daemon/terminalStream';
import type { Transport } from '../../daemon/transport';

/** A new shell is typed into once it has drawn its prompt: its first output, then this long with nothing more (as the daemon's `typeWhenReady` does). */
const PROMPT_QUIET_MS = 150;
/** The most a shell that prints nothing, or never stops, is waited for: the terminal's own queue then holds the line until the shell reads. */
const PROMPT_MAX_WAIT_MS = 3000;
/** How long the stream may take to open before the command is given up, so it never runs long after the click. */
const CONNECT_TIMEOUT_MS = 10_000;

const PASTE_ON = '\x1b[?2004h';
const PASTE_OFF = '\x1b[?2004l';
/** Ctrl+E, Ctrl+U: to the end of the line, then clear back from it, so what was left typed at the prompt does not become a part of the command. */
const CLEAR_LINE = '\x05\x15';

/** `busy`: the shell runs a program, which would have taken the command as its input, so nothing was sent. */
export type TypeCommandResult = 'sent' | 'busy' | 'failed';

/**
 * What to send so the shell runs `command`. Several lines go as one paste where the shell takes one, so they run as a whole and a program one of them starts does not read the next as
 * its input; a shell without it gets them line by line. Control characters are dropped: they would act on the shell without being seen in the message.
 */
export function commandInput(command: string, { paste, clear }: { paste: boolean; clear: boolean }): string {
    const text = command
        .replace(/\r\n?/g, '\n')
        // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what must not reach the shell
        .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
        .trim();
    const typed =
        paste && text.includes('\n')
            ? `\x1b[200~${text}\x1b[201~`
            : // A typed tab asks the shell for completions.
              text.replaceAll('\t', ' ').replaceAll('\n', '\r');

    return `${clear ? CLEAR_LINE : ''}${typed}\r`;
}

/**
 * Types a command into a shell and runs it, over a stream of its own, so it needs no terminal on screen. `fresh` is a shell that was just made and has yet to show its prompt; another one
 * should be at its prompt already, and is sent nothing when the daemon says it is not.
 */
export function typeCommand(
    transport: Pick<Transport, 'openTerminal'>,
    terminalId: TerminalId,
    command: string,
    fresh: boolean
): Promise<TypeCommandResult> {
    return new Promise(resolve => {
        const decoder = new TextDecoder();
        let stream: TerminalStream | undefined;
        let seen = '';
        let done = false;
        let quiet: ReturnType<typeof setTimeout> | undefined;
        let limit: ReturnType<typeof setTimeout> | undefined;
        const timeout = setTimeout(() => finish('failed'), CONNECT_TIMEOUT_MS);

        function finish(result: TypeCommandResult): void {
            if (done) return;

            done = true;
            clearTimeout(quiet);
            clearTimeout(limit);
            clearTimeout(timeout);
            stream?.close();
            resolve(result);
        }

        const takesPaste = () => seen.lastIndexOf(PASTE_ON) > seen.lastIndexOf(PASTE_OFF);
        const send = () => {
            const input = commandInput(command, { paste: takesPaste(), clear: !fresh });

            finish(stream?.write(input) ? 'sent' : 'failed');
        };
        const sendWhenQuiet = () => {
            clearTimeout(quiet);
            quiet = setTimeout(
                () => {
                    // The startup files of a new shell can pause before its prompt: several lines wait for the paste mode that comes with it, up to the limit.
                    if (!fresh || !command.trim().includes('\n') || takesPaste()) send();
                },
                fresh ? PROMPT_QUIET_MS : 0
            );
        };

        stream = transport.openTerminal(terminalId, {
            onScreen: screen => {
                if (screen.state === 'exited') return finish('failed');
                if (!fresh && screen.busy) return finish('busy');

                seen = screen.screen;
                limit ??= setTimeout(send, PROMPT_MAX_WAIT_MS);

                if (!fresh || seen.trim() !== '') sendWhenQuiet();
            },
            onOutput: data => {
                seen += decoder.decode(data, { stream: true });
                sendWhenQuiet();
            },
            onExit: () => finish('failed'),
            onStatus: () => undefined,
            onGone: () => finish('failed'),
        });

        // The answer can come before the stream was returned (a terminal that is not there).
        if (done) stream.close();
    });
}
