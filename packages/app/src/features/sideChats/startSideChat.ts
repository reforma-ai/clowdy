import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { runInAction, when } from 'mobx';

import { displayError } from '../../shared/i18nDaemon';
import { resolveSelection, visibleChats } from '../agents/agentTree';
import { setReplyQuote } from '../chats/composerQuotes';
import { panelTabBeforeAsk } from '../sidePanel/infoSelection';
import { sideChatsOf } from './sideChatsStore';

import type { Chat, Run } from '@clowdy/protocol';
import type { RootStore } from '../../stores';

const creating = new Set<string>();

/** Start a blank chat in the current chat's worktree, or in the space's main folder. */
export async function startBlankSideChat(root: RootStore, projectId: string): Promise<void> {
    const project = root.projectState(projectId);
    if (!project) return;
    const ui = typeof root.projectUi === 'function' ? root.projectUi(projectId) : root.ui.forProject(projectId);
    const chats = visibleChats([...project.chats.values()], ui.chatOrder);
    const current = resolveSelection(project.chats, chats, project.runs, ui.chatId, ui.runId, ui.draft, !!ui.checkout);
    await createSideChat(root, projectId, current.chat, current.run);
}

/** Create an independent chat with a live reference to the source. */
export async function startSideChat(
    root: RootStore,
    source: Chat,
    run: Run | undefined,
    itemId: string,
    text: string,
    role: 'user' | 'assistant'
): Promise<void> {
    await createSideChat(root, source.projectId, source, run, { itemId, text, role });
}

async function createSideChat(
    root: RootStore,
    projectId: string,
    source?: Chat,
    run?: Run,
    quote?: { itemId: string; text: string; role: 'user' | 'assistant' }
): Promise<void> {
    if (source?.workspace && !source.workspace.ready) {
        toast.error({ message: m.desktop_conversation_wait_until_the_worktree_is_ready() });
        return;
    }
    const key = quote ? `${source!.id}:${quote.itemId}` : `blank:${projectId}`;
    if (creating.has(key)) return;
    creating.add(key);
    const ui = typeof root.projectUi === 'function' ? root.projectUi(projectId) : root.ui.forProject(projectId);
    const currentProject = root.projectState(projectId);
    if (currentProject && !ui.draft) {
        const chats = visibleChats([...currentProject.chats.values()], ui.chatOrder);
        const current = resolveSelection(
            currentProject.chats,
            chats,
            currentProject.runs,
            ui.chatId,
            ui.runId,
            ui.draft,
            !!ui.checkout
        );
        const selectedRun = ui.runId === null ? undefined : currentProject.runs.get(ui.runId);
        const showingRun = selectedRun && current.chat?.orchestratorRunId === selectedRun.rootRunId;
        if (current.chat && ui.chatId !== current.chat.id && !showingRun) {
            // Remember the displayed fallback without navigating or changing the side panel.
            runInAction(() => {
                ui.chatId = current.chat!.id;
            });
        }
    }
    const storeKey = typeof root.uiProjectIdFor === 'function' ? root.uiProjectIdFor(projectId) : projectId;
    const store = sideChatsOf(storeKey);
    const selectionVersion = store.start();
    if (store.docked) {
        store.rememberPanelTab(panelTabBeforeAsk(currentProject, ui));
        ui.openSidePanelTab('sideChats');
    }
    try {
        const command = {
            type: 'chat.create' as const,
            projectId,
            sideChat: true,
            ...(source?.folderId && { folderId: source?.folderId }),
            ...(source?.workspace && { workspace: { mode: 'existing' as const, path: source.workspace.path } }),
            ...((source?.engine ?? run?.engine) ? { engine: source?.engine ?? run?.engine } : {}),
            ...((source?.model ?? run?.model) ? { model: source?.model ?? run?.model } : {}),
            ...((source?.effort ?? run?.effort) ? { effort: source?.effort ?? run?.effort } : {}),
            ...(source?.mode && { mode: source?.mode }),
        };
        // The side chat reads the chat it is about, so it is made on the device of that chat.
        const result = await root.command(command, source && root.resolveDaemonId({ projectId, chatId: source.id }));
        if (!result.ok) {
            toast.error({ message: displayError(result.error) || m.desktop_conversation_couldn_t_open_chat() });
            return;
        }
        const { chat } = result.data as { chat: Chat };
        if (quote && source) setReplyQuote(chat.id, { chatId: source.id, ...quote });
        store.add(chat.id, false, store.isCurrentSelection(selectionVersion));
        const project = root.projectState(projectId);
        if (project && !project.chats.has(chat.id)) {
            await when(() => project.chats.has(chat.id), { timeout: 5000 }).catch(() => undefined);
        }
    } finally {
        creating.delete(key);
        store.finish();
    }
}
