import { killTree } from '../process/kill';

import type { Project, TerminalInfo } from '@clowdy/protocol';
import type { TerminalService } from './service';

/** Run a trusted program on the selected daemon's terminal and report its exit. */
export async function runTerminalOperation(
    terminals: TerminalService,
    project: Project,
    command: {
        program: string;
        args: string[];
        cwd: string;
        env: Record<string, string>;
        onOutput?: (text: string) => void;
    },
    signal: AbortSignal,
    onStart: (terminal: TerminalInfo) => void
): Promise<number> {
    const folder = project.folders[0];
    if (!folder) throw new Error('The personal space is not available on this machine');
    if (signal.aborted) throw new Error('The operation was interrupted');
    const decoder = new TextDecoder();
    return new Promise((resolve, reject) => {
        let terminal: TerminalInfo | undefined;
        let pid: number | undefined;
        let cancelled = false;
        const cancel = () => {
            cancelled = true;
            if (pid !== undefined) killTree(pid, 'SIGKILL');
            if (terminal) terminals.find(terminal.id)?.kill();
        };
        try {
            terminal = terminals.createOperation(
                project,
                {
                    projectId: project.id,
                    folderId: folder.id,
                    cols: 80,
                    rows: 24,
                },
                {
                    command: command.program,
                    args: command.args,
                    cwd: command.cwd,
                    env: command.env,
                    onOutput: data => command.onOutput?.(decoder.decode(data, { stream: true })),
                    onCancel: () => {
                        cancelled = true;
                    },
                    onExit: code => {
                        signal.removeEventListener('abort', cancel);
                        if (pid !== undefined) killTree(pid, 'SIGKILL');
                        if (cancelled) reject(new Error('The operation was interrupted'));
                        else resolve(code);
                    },
                }
            );
            pid = terminals.require(terminal.id).pid;
            signal.addEventListener('abort', cancel, { once: true });
            if (signal.aborted) cancel();
            onStart(terminal);
        } catch (error) {
            signal.removeEventListener('abort', cancel);
            if (terminal) {
                if (pid !== undefined) killTree(pid, 'SIGKILL');
                terminals.find(terminal.id)?.kill();
            }
            reject(error);
        }
    });
}
