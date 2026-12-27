import * as m from '@clowdy/i18n/messages';
export type ToolIcon =
    | 'file'
    | 'read'
    | 'search'
    | 'edit'
    | 'terminal'
    | 'tool'
    | 'workspace'
    | 'web'
    | 'folder'
    | 'mcp'
    | 'clock'
    | 'skill'
    | 'stop'
    | 'click'
    | 'drag'
    | 'type'
    | 'scroll'
    | 'look'
    | 'app';

export interface ToolView {
    icon: ToolIcon;
    /** What the tool is doing, in the present tense: `Reading file`. For a command, what the agent says it does, and empty when it said nothing: the command speaks for itself. */
    verb: string;
    /** The path, pattern or command it works on, shown as a code chip. */
    target?: string;
    diff?: { added: number; removed: number };
    /** What the call shows when opened is a log, which the card labels as one, and the input says nothing that the verb and the chip do not. */
    log?: true;
    fileOperation?: true;
    /** The header already describes the input; show any meaningful arguments separately. */
    compactInput?: true;
    /** The keys of the input that the header already shows: the opened call does not repeat them. */
    shownKeys?: readonly string[];
}

/** The name of the step the daemon runs, as a tool call of the chat's stream, to make the worktree a chat works in (`Prepare workspace`). Its output is git's own log. */
export const WORKSPACE_TOOL = 'workspace';

/** What of a call decides how it reads: whether it is still going, and why it failed. */
export interface ToolStatus {
    state: 'running' | 'done' | 'error';
    error?: string;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first of `keys` that holds a non-empty string. */
export function firstString(value: unknown, keys: string[]): string | undefined {
    if (!isRecord(value)) return undefined;

    for (const key of keys) {
        const found = value[key];

        if (typeof found === 'string' && found !== '') return found;
    }

    return undefined;
}

/** `create_task` becomes `Create task`. */
function humanize(name: string): string {
    const words = name
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
        .toLowerCase();

    return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Counts supplied by the tool, never estimates from a requested edit or write. */
function diffStat(output: unknown): ToolView['diff'] {
    if (
        isRecord(output) &&
        Number.isSafeInteger(output.added) &&
        Number.isSafeInteger(output.removed) &&
        (output.added as number) >= 0 &&
        (output.removed as number) >= 0
    ) {
        return { added: output.added as number, removed: output.removed as number };
    }

    return undefined;
}

/** Commands may arrive as text or as an argument vector. Keep array boundaries visible. */
export function commandOf(input: unknown): string | undefined {
    if (typeof input === 'string' && input.trim()) return input;
    if (!isRecord(input)) return undefined;
    for (const key of ['command', 'cmd', 'CommandLine']) {
        const value = input[key];
        if (typeof value === 'string' && value.trim()) return value;
        if (Array.isArray(value) && value.length > 0 && value.every(part => typeof part === 'string')) {
            return JSON.stringify(value);
        }
    }
    return undefined;
}

const PATH_KEYS = ['file_path', 'path', 'file', 'filePath', 'Path', 'notebook_path', 'notebookPath'];

// The names agents give their tools, as `toolKey` writes them: lower case, letters and digits only.
const READ_TOOLS = ['read', 'readfile', 'view', 'cat'];
const EDIT_TOOLS = ['edit', 'multiedit', 'editfile', 'notebookedit', 'strreplace', 'strreplaceeditor', 'applypatch'];
const WRITE_TOOLS = ['write', 'writefile', 'createfile'];
const SEARCH_TOOLS = ['grep', 'search', 'ripgrep', 'websearch', 'searchweb', 'grepsearch'];
const GLOB_TOOLS = ['glob', 'findbyname'];
const LIST_TOOLS = ['ls', 'list', 'listdir', 'listdirectory'];
export const COMMAND_TOOLS = [
    'bash',
    'shell',
    'run',
    'runcommand',
    'exec',
    'execcommand',
    'terminal',
    'command',
    'powershell',
    'pwsh',
];
const DELETE_TOOLS = ['delete', 'deletefile', 'remove', 'removefile'];
const MOVE_TOOLS = ['move', 'movefile', 'rename', 'renamefile'];

export const toolKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The daemon's browser call, not unrelated tools that happen to mention a browser. */
export const isBrowserCall = (name: string) => name.toLowerCase() === 'browser';

/** True when a `browser` stream row represents a native Computer Use (`computer_js`) call that did not target the embedded browser. */
export const isComputerSurface = (input: unknown): boolean => isRecord(input) && input.surface === 'computer';

/** What a browser call did, from the most telling to the least: the icon of its row is the first one it did. `read` is last because most calls end with a look. */
const BROWSER_ICONS: readonly (readonly [string, ToolIcon])[] = [
    ['navigate', 'web'],
    ['drag', 'drag'],
    ['click', 'click'],
    ['type', 'type'],
    ['select', 'click'],
    ['scroll', 'scroll'],
    ['hover', 'click'],
    ['app', 'app'],
    ['wait', 'clock'],
    ['read', 'look'],
];

/** What a browser call did, in the order it did it, as the daemon says (`input.operations`: `navigate`, `click`, `type`...). Nothing when it does not say. */
export function browserOperations(input: unknown): string[] {
    const operations = isRecord(input) && Array.isArray(input.operations) ? input.operations : [];

    return operations.filter((operation): operation is string => typeof operation === 'string');
}

/** The icon of a browser or Computer Use call: what it did, when the daemon said (`input.operations`), else `app` for Computer Use or the globe for browser. */
export function browserIcon(input: unknown): ToolIcon {
    const operations = browserOperations(input);

    return (
        BROWSER_ICONS.find(([operation]) => operations.includes(operation))?.[1] ??
        (isComputerSurface(input) ? 'app' : 'web')
    );
}

/**
 * What the opened call shows of its input, as the person would write it: a text input as it is, a record without the keys the header shows (a title) and
 * without the empty ones, and the one string a record is left with as it is, not as escaped JSON. Nothing when nothing is left.
 */
export function inputText(input: unknown, shown: readonly string[] = []): string | undefined {
    if (typeof input === 'string') return input.trim() ? input : undefined;
    if (input === undefined || input === null) return undefined;
    if (!isRecord(input)) return JSON.stringify(input, null, 2);

    const rest = Object.entries(input).filter(
        ([key, value]) => !shown.includes(key) && value !== undefined && value !== null && value !== ''
    );

    if (rest.length === 0) return undefined;
    if (rest.length === 1 && typeof rest[0][1] === 'string') return rest[0][1];

    return JSON.stringify(Object.fromEntries(rest), null, 2);
}

/** ACP sometimes supplies only a display title instead of structured arguments. */
function titledFile(name: string, input: unknown): { operation: 'read' | 'edit' | 'write'; path: string } | undefined {
    if (commandOf(input)) return undefined;
    const title = firstString(input, ['title']);
    const match = /^(Read|Edit|Write|StrReplace) file\s+(['"])(.+)\2$/i.exec(title?.trim() ?? '');
    if (match) {
        const operation = match[1].toLowerCase();
        return { operation: operation === 'read' ? 'read' : operation === 'write' ? 'write' : 'edit', path: match[3] };
    }

    // Some ACP agents supply only a title such as `Read b.ts` with kind `read`.
    // Require a path-like value and a matching file tool, never an arbitrary command title.
    const plain = /^(Read|Edit|Write)\s+(.+)$/i.exec(title?.trim() ?? '');
    if (!plain || !/[./\\]/.test(plain[2])) return undefined;
    const operation = plain[1].toLowerCase();
    const key = toolKey(name);
    if (operation === 'read' && READ_TOOLS.includes(key)) return { operation, path: plain[2] };
    if (operation === 'edit' && EDIT_TOOLS.includes(key)) return { operation, path: plain[2] };
    if (operation === 'write' && WRITE_TOOLS.includes(key)) return { operation, path: plain[2] };
    return undefined;
}

/** A path under the chat's working directory, including the directory itself as an empty path. */
export function pathInWorkingDirectory(path: string, cwd?: string): string | undefined {
    if (!cwd) return undefined;
    const target = path.replaceAll('\\', '/');
    const directory = cwd.replaceAll('\\', '/');
    const root = directory.replace(/\/+$/, '');
    const windows = /^[a-z]:\//i.test(directory);
    const a = windows ? target.toLowerCase() : target;
    const b = windows ? root.toLowerCase() : root;
    if (a === b && b !== '') return '';
    if (!a.startsWith(`${b}/`)) return undefined;
    return target.slice(root.length + 1).replace(/^\/+/, '');
}

/**
 * A path as the daemon of the checkout is asked about it: relative when it is inside, since a daemon reached through the relay takes no
 * other. A backslash is part of a name on POSIX, so such a path stays as written there.
 */
export function pathForCheckout(path: string, checkout?: string): string {
    const windows = /^[a-z]:[\\/]|^\\\\/i.test(checkout ?? '');
    return windows || !path.includes('\\') ? (pathInWorkingDirectory(path, checkout) ?? path) : path;
}

/** Shorten child paths and keep the full working directory when displaying its name. */
export function relativeToolPath(path: string, cwd?: string): string {
    return pathInWorkingDirectory(path, cwd) || path;
}

const formatMcpTool = (tool: string) =>
    tool
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
        .toLowerCase();

/** MCP tool invocation shape sent by Codex (`server`/`tool`), Antigravity (`ServerName`/`ToolName`), or Claude (`mcp__<server>__<tool>`). */
function mcpCallOf(name: string, input: unknown): { server: string; tool: string; fromInput: boolean } | undefined {
    const server = firstString(input, ['server', 'ServerName'])?.trim();
    const tool = firstString(input, ['tool', 'ToolName'])?.trim();
    if (server && tool) return { server, tool, fromInput: true };
    if (!/^mcp__/i.test(name)) return undefined;
    const rest = name.slice(5);
    const separator = rest.indexOf('__');
    if (separator <= 0) return undefined;
    const namedTool = rest.slice(separator + 2);
    return namedTool ? { server: rest.slice(0, separator), tool: namedTool, fromInput: false } : undefined;
}

/** Unwrapped argument payload of an MCP call across Codex (`arguments`), Antigravity (`Arguments`), and Claude (direct input). */
export function mcpPayload(name: string, input: unknown): unknown {
    const mcp = mcpCallOf(name, input);
    if (!mcp || !isRecord(input)) return undefined;
    if (!mcp.fromInput) return input;
    return (
        input.arguments ??
        input.Arguments ??
        Object.fromEntries(
            Object.entries(input).filter(
                ([key]) => !['server', 'tool', 'ServerName', 'ToolName', 'toolSummary'].includes(key)
            )
        )
    );
}

/** Non-empty key-value argument rows of an MCP call when its unwrapped payload is a record. */
export function mcpArguments(name: string, input: unknown): readonly [string, unknown][] | undefined {
    const mcp = mcpCallOf(name, input);
    if (!mcp) return undefined;
    const payload = mcpPayload(name, input);
    if (!isRecord(payload)) return undefined;
    return Object.entries(payload).filter(([, value]) => value !== undefined && value !== null && value !== '');
}

/** Names delivered by providers for image generation, including ACP's display title. */
export const isImageGenerationTool = (name: string) =>
    ['imagegeneration', 'imagegen', 'imagegenimagegen'].includes(toolKey(name));

/** What the agent says a command does: one line, and not the command again. */
function commandTitle(input: unknown, command?: string): string {
    for (const key of ['description', 'toolSummary', 'title']) {
        const title = firstString(input, [key])?.split('\n')[0]?.trim();

        if (title && title !== command?.trim()) return title;
    }

    return '';
}

/**
 * How a tool call reads in the stream. The daemon passes the engine's tool names and inputs through, so this
 * recognises the common shapes (Claude Code's `Read`, `Edit`, `Write`, `Bash`, `Grep`, `Glob`, and close
 * relatives) and falls back to the humanized tool name and its first short text argument. The daemon's own `workspace` step reads
 * `Preparing workspace` while it runs and `Prepared workspace` once it is over (`Prepare workspace`, struck through, when it failed, which is why `status` is asked), with the branch it
 * makes the worktree on as its chip.
 */
export function describeTool(
    name: string,
    input: unknown,
    output?: unknown,
    status?: ToolStatus,
    mode: 'card' | 'activity' = 'card'
): ToolView {
    const showsActivityTarget = mode === 'activity';

    if (isBrowserCall(name)) {
        const computer = isComputerSurface(input);
        return {
            icon: browserIcon(input),
            verb:
                firstString(input, ['title'])?.trim() ||
                (computer ? m.desktop_tool_verb_computer() : m.desktop_tool_verb_browser()),
            shownKeys: computer
                ? ['title', 'url', 'pageTitle', 'operations', 'surface']
                : ['title', 'url', 'pageTitle', 'operations'],
        };
    }
    if (name === WORKSPACE_TOOL) {
        const verb =
            status?.state === 'running'
                ? m.desktop_tool_verb_workspace_preparing()
                : status?.state === 'error'
                  ? m.desktop_tool_verb_workspace_prepare()
                  : m.desktop_tool_verb_workspace_prepared();

        return { icon: 'workspace', verb, target: firstString(input, ['branch']), log: true };
    }
    const mcpCall = mcpCallOf(name, input);
    if (mcpCall) {
        return {
            icon: 'mcp',
            verb: showsActivityTarget ? m.desktop_tool_activity_call() : m.desktop_tool_verb_call(),
            target: formatMcpTool(mcpCall.tool),
            ...(mcpCall.fromInput && { shownKeys: ['server', 'tool', 'ServerName', 'ToolName'] }),
        };
    }

    const key = toolKey(name);

    const titled = titledFile(name, input);
    if (
        titled &&
        (COMMAND_TOOLS.includes(key) ||
            READ_TOOLS.includes(key) ||
            EDIT_TOOLS.includes(key) ||
            WRITE_TOOLS.includes(key))
    ) {
        return {
            icon: titled.operation === 'read' ? 'read' : 'edit',
            verb:
                titled.operation === 'read'
                    ? showsActivityTarget
                        ? m.desktop_tool_activity_read_file()
                        : m.desktop_tool_verb_read_file()
                    : titled.operation === 'write'
                      ? showsActivityTarget
                          ? m.desktop_tool_activity_write_file()
                          : m.desktop_tool_verb_write_file()
                      : showsActivityTarget
                        ? m.desktop_tool_activity_edit_file()
                        : m.desktop_tool_verb_edit_file(),
            target: titled.path,
            fileOperation: true,
        };
    }

    if (READ_TOOLS.includes(key))
        return {
            icon: 'read',
            verb: showsActivityTarget ? m.desktop_tool_activity_read_file() : m.desktop_tool_verb_read_file(),
            target: firstString(input, PATH_KEYS),
            fileOperation: true,
        };

    if (EDIT_TOOLS.includes(key)) {
        return {
            icon: 'edit',
            ...(key !== 'applypatch' && { fileOperation: true as const }),
            verb: showsActivityTarget ? m.desktop_tool_activity_edit_file() : m.desktop_tool_verb_edit_file(),
            target: firstString(input, PATH_KEYS),
            diff: status && status.state !== 'done' ? undefined : diffStat(output),
        };
    }

    if (WRITE_TOOLS.includes(key)) {
        return {
            icon: 'edit',
            fileOperation: true,
            verb: showsActivityTarget ? m.desktop_tool_activity_write_file() : m.desktop_tool_verb_write_file(),
            target: firstString(input, PATH_KEYS),
            diff: status && status.state !== 'done' ? undefined : diffStat(output),
        };
    }

    if (['webfetch', 'fetch'].includes(key))
        return { icon: 'web', verb: m.desktop_tool_verb_fetch_page(), target: firstString(input, ['url']) };

    if (['listmcpresourcestool', 'listmcpresources', 'listresources'].includes(key))
        return {
            icon: 'mcp',
            verb: m.desktop_tool_verb_list_resources(),
            target: firstString(input, ['server', 'ServerName']),
        };

    if (['readmcpresourcetool', 'readmcpresource', 'readresource'].includes(key))
        return { icon: 'mcp', verb: m.desktop_tool_verb_read_resource(), target: firstString(input, ['uri', 'Uri']) };

    if (key === 'toolsearch') {
        const query = firstString(input, ['query']);
        return {
            icon: 'search',
            verb: m.desktop_tool_verb_search_tools(),
            target: query?.replace(/^select:/i, ''),
            compactInput: true,
        };
    }

    if (key === 'skill')
        return {
            icon: 'skill',
            verb: m.desktop_tool_verb_use_skill(),
            target: firstString(input, ['skill', 'name']),
            compactInput: true,
        };

    if (key === 'taskstop')
        return {
            icon: 'stop',
            verb: m.desktop_tool_verb_stop_task(),
            target: firstString(input, ['task_id', 'taskId']),
            compactInput: true,
        };

    if (DELETE_TOOLS.includes(key))
        return { icon: 'file', verb: m.desktop_tool_verb_remove_file(), target: firstString(input, PATH_KEYS) };

    if (MOVE_TOOLS.includes(key))
        return {
            icon: 'file',
            verb: m.desktop_tool_verb_move_file(),
            target: firstString(input, [...PATH_KEYS, 'source', 'source_path']),
        };

    if (['createdirectory', 'mkdir'].includes(key))
        return { icon: 'folder', verb: m.desktop_tool_verb_create_folder(), target: firstString(input, PATH_KEYS) };

    if (SEARCH_TOOLS.includes(key))
        return {
            icon: 'search',
            verb: m.common_searching(),
            target: firstString(input, ['pattern', 'query', 'q', 'Pattern', 'Query']),
        };

    if ([...GLOB_TOOLS, ...LIST_TOOLS].includes(key))
        return {
            icon: 'search',
            verb: showsActivityTarget ? m.desktop_tool_activity_find_files() : m.desktop_tool_verb_find_files(),
            target: firstString(input, ['pattern', 'path', 'Path', 'SearchDirectory', 'DirectoryPath']),
        };

    if (COMMAND_TOOLS.includes(key)) {
        const command = commandOf(input);

        return {
            icon: 'terminal',
            verb: commandTitle(input, command) || (command ? '' : m.desktop_conversation_running_command()),
            target: command,
        };
    }

    const summary = firstString(input, ['toolSummary']);
    const targetEntry = isRecord(input)
        ? Object.entries(input).find(
              (entry): entry is [string, string] =>
                  entry[0] !== 'toolSummary' && typeof entry[1] === 'string' && entry[1] !== '' && entry[1].length <= 80
          )
        : undefined;
    const target = targetEntry?.[1];

    const mcp = /^mcp(?:__|[/. :])/i.test(name);
    const verb = summary || humanize(name) || m.desktop_tool_verb_generic();
    const shownKeys = [summary ? 'toolSummary' : undefined, targetEntry?.[0]].filter(
        (key): key is string => key !== undefined
    );

    const waiting =
        ['wait', 'waitagent'].includes(key) || (key === 'taskoutput' && (!isRecord(input) || input.block !== false));

    return {
        icon: waiting ? 'clock' : mcp ? 'mcp' : 'tool',
        verb: mcp && !summary ? verb.replace(/^Mcp\b/, 'MCP') : verb,
        target,
        // The chip shows this value: the opened call keeps the rest of the input.
        ...(shownKeys.length > 0 && { shownKeys }),
    };
}

/** What a tool call does, in the terms a summary of many calls needs (`summarizeTools`). */
export type ToolActivity = 'read' | 'list' | 'search' | 'edit' | 'command' | 'other';

/**
 * What a call does and, for those that work on a file or a folder, which one, so that reading the same file twice is one file. A search covers the web
 * (`WebSearch`, `WebFetch`); an edit covers writing, deleting and moving a file. Anything else is `other`.
 */
export function classifyTool(name: string, input: unknown): { activity: ToolActivity; target?: string } {
    if (mcpCallOf(name, input)) return { activity: 'other' };

    const key = toolKey(name);
    const titled = titledFile(name, input);

    if (titled && [...COMMAND_TOOLS, ...READ_TOOLS, ...EDIT_TOOLS, ...WRITE_TOOLS].includes(key))
        return { activity: titled.operation === 'read' ? 'read' : 'edit', target: titled.path };

    if (READ_TOOLS.includes(key)) return { activity: 'read', target: firstString(input, PATH_KEYS) };

    if ([...EDIT_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS, ...MOVE_TOOLS].includes(key))
        return { activity: 'edit', target: firstString(input, [...PATH_KEYS, 'source', 'source_path']) };

    if ([...SEARCH_TOOLS, ...GLOB_TOOLS, 'webfetch', 'fetch'].includes(key)) return { activity: 'search' };

    // A listing with no folder named is the working folder.
    if (LIST_TOOLS.includes(key))
        return {
            activity: 'list',
            target: firstString(input, ['path', 'Path', 'dir', 'directory', 'DirectoryPath']) ?? '.',
        };

    if (COMMAND_TOOLS.includes(key)) return { activity: 'command' };

    return { activity: 'other' };
}
