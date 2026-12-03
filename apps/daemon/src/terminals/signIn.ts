import { getPersonalProject } from '../db/projects';
import { resolvePlace } from '../domain/places';
import { unavailable } from '../errors';
import { typedCommand } from './commandLine';

import type { TerminalInfo } from '@clowdy/protocol';
import type { ProvidersService } from '../providers/service';
import type { Store } from '../store';
import type { TerminalService } from './service';

/**
 * Opens a terminal on this machine for the login of an agent the card cannot run (`Provider.terminalLogin`: Pi, OpenCode), with the command already typed, so the person never has to
 * find a shell on the machine the daemon runs on, a server included. The terminal is the personal space's: every daemon has one (a folder of its own in the data folder), whatever
 * projects it holds. The command is built here, from the program the daemon resolved for the agent (a copy Clowdy made is not on the shell's `PATH`) and the provider's own
 * arguments, quoted for the shell that starts; it replaces the shell, so the terminal ends when the login does.
 */
export async function startSignInTerminal(
    services: { store: Store; providers: ProvidersService; terminals: TerminalService },
    agentId: string,
    size: { cols: number; rows: number }
): Promise<TerminalInfo> {
    const { store, providers, terminals } = services;
    const { program, args } = await providers.terminalLogin(agentId);
    const project = getPersonalProject(store.db);
    const folder = project?.folders[0];

    if (!project || !folder) {
        throw unavailable('The personal space is not available on this machine, so no terminal can start in it');
    }

    return terminals.create(
        project,
        { projectId: project.id, folderId: folder.id, ...size },
        resolvePlace(store, project, folder.id),
        shell => `${typedCommand(shell, program, args)}\r`
    );
}
