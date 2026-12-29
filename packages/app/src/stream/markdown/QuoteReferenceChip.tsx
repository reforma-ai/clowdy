import { Chip } from '@clowdy/components/Chip';
import { FileIcon } from '@clowdy/components/FileIcon';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Terminal } from '@clowdy/icons/14';
import { type ChatWorkspace, type QuoteReference, quoteDisplayLabel, quoteLineRange } from '@clowdy/protocol';
import { createContext } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { openInFiles } from '../../features/files/openInFiles';
import { currentPlace, type Place, placeKey, placeOf, placePath } from '../../features/sidePanel/currentPlace';
import { terminalsStoreOf } from '../../features/terminal/useTerminalsStore';
import { type ProjectState, type ProjectUi, useOptionalProjectState, useOptionalRootStore } from '../../stores';
import { pathForCheckout, relativeToolPath } from '../toolView';
import { normalizeChipPath } from './chipPath';
import styles from './QuoteReferenceChip.module.css';
import { useSelectionPress } from './selectionPress';

import type { PressEvent } from 'react-aria-components';

const ICON_SIZE = 12;
const MAX_PREVIEW_LINES = 10;
const MAX_PREVIEW_CHARS = 600;

export const QuoteReferences = createContext<readonly QuoteReference[] | undefined>(undefined);

/** Shorten long snippets for hover preview while keeping indentation and line count context. */
export function quotePreviewLines(text: string): { snippet: string; hiddenLines: number } {
    const lines = text.split('\n');
    const kept: string[] = [];
    let chars = 0;

    for (const line of lines) {
        if (kept.length >= MAX_PREVIEW_LINES) break;
        const nextChars = chars + (kept.length > 0 ? 1 : 0) + line.length;
        if (nextChars > MAX_PREVIEW_CHARS) {
            const room = Math.max(0, MAX_PREVIEW_CHARS - chars - (kept.length > 0 ? 1 : 0));
            if (room > 0 || kept.length === 0) kept.push(`${line.slice(0, Math.max(1, room)).trimEnd()}…`);
            break;
        }
        kept.push(line);
        chars = nextChars;
    }

    return {
        snippet: kept.join('\n'),
        hiddenLines: Math.max(0, lines.length - kept.length),
    };
}

function QuoteTooltip({ quote, sourceLabel }: { quote: QuoteReference; sourceLabel: string }) {
    const range = quoteLineRange(quote);
    const linesText = quote.from === quote.to ? `Line ${range}` : `Lines ${range}`;
    const { snippet, hiddenLines } = quotePreviewLines(quote.text);
    const truncatedLines =
        quote.originalTo !== undefined && quote.originalTo > quote.to ? quote.originalTo - quote.to : 0;
    const extraLines = hiddenLines + truncatedLines;

    return (
        <div className={styles.preview}>
            <div className={styles.header}>
                <span className={styles.source}>{sourceLabel}</span>
                <span className={styles.lines}>{linesText}</span>
            </div>
            <pre className={styles.code}>{snippet}</pre>
            {extraLines > 0 && (
                <span className={styles.more}>{extraLines === 1 ? '+1 more line' : `+${extraLines} more lines`}</span>
            )}
        </div>
    );
}

/** Collect all known worktrees in the project across current place, side panel, draft, checkout, and chats. */
function knownWorkspaces(project: ProjectState, ui: ProjectUi, current: Place): ChatWorkspace[] {
    const seen = new Set<string>();
    const list: ChatWorkspace[] = [];
    const add = (workspace: ChatWorkspace | null | undefined) => {
        if (!workspace || seen.has(workspace.id)) return;
        seen.add(workspace.id);
        list.push(workspace);
    };

    add(current.workspace);
    add(ui.sidePanelPlace?.workspace);
    add(ui.draftWorkspaceRow);
    add(ui.checkout?.workspace);
    for (const chat of project.chats.values()) add(chat.workspace);

    return list;
}

/** Candidate places to search when opening a quoted file path, ordered from most specific to fallback folders. */
function candidatePlaces(project: ProjectState, ui: ProjectUi, current: Place): Place[] {
    const seen = new Set<string>();
    const list: Place[] = [];
    const add = (place: Place | null | undefined) => {
        if (!place) return;
        const normalized = placeOf(place);
        const key = placeKey(normalized);
        if (seen.has(key)) return;
        seen.add(key);
        list.push(normalized);
    };

    add(current);
    add(ui.sidePanelPlace);
    add(ui.checkout);

    const foldersById = new Map(project.project.folders.map(folder => [folder.id, folder]));
    for (const workspace of knownWorkspaces(project, ui, current)) {
        const folder = foldersById.get(workspace.folderId);
        if (folder) add({ folder, workspace });
    }
    for (const folder of project.project.folders) add({ folder });

    return list;
}

/**
 * Inline chip for a quoted Terminal, Files, or Changes selection.
 * Hover previews the quoted snippet; click opens the terminal session or jumps to the file line.
 */
export function QuoteReferenceChip({ quote, inComposer = false }: { quote: QuoteReference; inComposer?: boolean }) {
    const root = useOptionalRootStore();
    const project = useOptionalProjectState();
    const boundTransport = useOptionalPlaceTransport();
    const ui =
        root && project && typeof root.projectUi === 'function' && project.project?.folders?.length
            ? root.projectUi(project.id)
            : undefined;
    const { onPressStart, isSelectionPress } = useSelectionPress();
    const label = quoteDisplayLabel(quote);

    const sourceLabel = (() => {
        if (quote.kind === 'terminal') return quote.label;
        const clean = normalizeChipPath(quote.path);
        if (project && ui) {
            const relative = relativeToolPath(clean, placePath(currentPlace(project, ui)));
            if (relative && !relative.split('/').includes('..')) return relative;
        }
        return clean;
    })();

    const open = async (event: PressEvent) => {
        if (isSelectionPress(event) || !root || !project || !ui) return;
        const current = currentPlace(project, ui);

        if (quote.kind === 'terminal') {
            const transport =
                boundTransport ?? root.transportFor({ projectId: project.id, workspaceId: current.workspace?.id });
            const daemonId = root.daemonIdForTransport(transport);
            const terminals = terminalsStoreOf(transport);
            const find = () =>
                quote.terminalId ? terminals.sessions.find(session => session.id === quote.terminalId) : undefined;
            let session = find();
            if (!session) {
                if (!terminals.isLoaded(project.id)) await terminals.load(project.id);
                else await terminals.reload(project.id);
                session = find();
            }
            if (!session) {
                toast.info({ message: 'That terminal is no longer open' });
                return;
            }
            const folder = project.project.folders.find(candidate => candidate.id === session.info.folderId);
            if (folder) {
                const workspace = session.info.workspaceId
                    ? knownWorkspaces(project, ui, current).find(candidate => candidate.id === session.info.workspaceId)
                    : undefined;
                if (!session.info.workspaceId || workspace) {
                    const place: Place = workspace ? { folder, workspace } : { folder };
                    ui.setSidePanelPlace(place, daemonId);
                }
            }
            terminals.select(session);
            ui.openSidePanelTab('terminal');
            return;
        }

        for (const place of candidatePlaces(project, ui, current)) {
            const transport =
                boundTransport ?? root.transportFor({ projectId: project.id, workspaceId: place.workspace?.id });
            try {
                const resolved = await transport.resolvePath(
                    project.id,
                    { folderId: place.folder.id, workspaceId: place.workspace?.id },
                    pathForCheckout(quote.path, placePath(place))
                );
                if (resolved.kind === 'file' && resolved.relative !== null) {
                    const opened = await openInFiles(root, project.id, place, resolved.relative, {
                        selection: { from: { line: quote.from, column: 1 } },
                        transport,
                    });
                    if (opened) return;
                }
            } catch {
                // Try next place or fall through to toast.
            }
        }

        toast.error({ message: m.desktop_conversation_couldn_t_open_this_path() });
    };

    const icon =
        quote.kind === 'terminal' ? (
            <Terminal width={ICON_SIZE} height={ICON_SIZE} />
        ) : (
            <FileIcon path={normalizeChipPath(quote.path)} kind="file" />
        );

    const interactive = Boolean(root && project && ui);

    return (
        <Chip
            data-chip
            icon={icon}
            tooltip={<QuoteTooltip quote={quote} sourceLabel={sourceLabel} />}
            aria-label={m.desktop_open_name({ name: label })}
            tabIndex={inComposer ? -1 : undefined}
            onPressStart={interactive ? onPressStart : undefined}
            onPress={interactive ? event => void open(event) : undefined}
        >
            {label}
        </Chip>
    );
}
