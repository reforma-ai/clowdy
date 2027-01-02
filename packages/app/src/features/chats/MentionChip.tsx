import { Chip } from '@clowdy/components/Chip';
import { FileIcon } from '@clowdy/components/FileIcon';
import { Message, Page, Terminal, Workflow } from '@clowdy/icons/14';

import { taskChipIcon } from '../../shared/TaskChip';
import { TaskPreview } from '../../shared/TaskPreview';
import { useOptionalProjectState, useProjectState } from '../../stores';
import { QuoteReferenceChip } from '../../stream/markdown/QuoteReferenceChip';
import { ChatIcon } from '../agents/ChatIcon';
import { statusTone } from '../tasks/status';
import { parseQuoteReference } from './codeQuote';

import type { ComposerMentionAttrs, RichInputMentionRenderProps } from '@clowdy/components/RichInput';
import type { ReactNode } from 'react';

const ICON_SIZE = 12;

/** The mark of a chat, document or file mention. Task mentions follow their current status. */
export function mentionIcon({ kind, data }: Pick<ComposerMentionAttrs, 'kind' | 'data'>, size = ICON_SIZE): ReactNode {
    switch (kind) {
        case 'annotation':
        case 'chat':
            return <Message width={size} height={size} />;
        case 'automation':
            return <Workflow width={size} height={size} />;
        case 'doc':
            return <Page width={size} height={size} />;
        case 'file': {
            const { path, directory } = (data ?? {}) as { path?: unknown; directory?: unknown };

            // A folder pasted from Finder or the tree is a chip of this kind too.
            return <FileIcon path={String(path ?? '')} kind={directory === true ? 'directory' : 'file'} />;
        }
        case 'quote': {
            const quote = parseQuoteReference(data);
            if (!quote) return null;
            return quote.kind === 'terminal' ? (
                <Terminal width={size} height={size} />
            ) : (
                <FileIcon path={quote.path} kind="file" />
            );
        }
        default:
            return null;
    }
}

/** A task mention: the task chip of the chat, out of the tab order since it is part of the text. */
function TaskMentionChip({ mention }: Pick<RichInputMentionRenderProps, 'mention'>) {
    const project = useProjectState();
    const task = project.taskOfKey(mention.label);
    const status = project.statuses.find(candidate => candidate.id === task?.statusId);
    const title = task?.title ?? (mention.data as { title?: string } | null)?.title;

    return (
        <TaskPreview title={title ?? mention.label} description={task?.description} status={status}>
            {previewId => (
                <Chip
                    tone={statusTone(status?.category)}
                    icon={taskChipIcon(status)}
                    aria-describedby={previewId}
                    data-chip
                    tabIndex={-1}
                >
                    {mention.label}
                </Chip>
            )}
        </TaskPreview>
    );
}

/** A skill asked for in a message that was sent: the plate it had in the box, with its description as the hover title. */
export function SkillChip({ name, description }: { name: string; description?: string }) {
    return (
        <Chip data-chip title={description}>
            {`/${name}`}
        </Chip>
    );
}

/** A chat mention: shows the referenced chat's provider mark once started, falling back to a speech bubble. */
function ChatMentionChip({ mention }: Pick<RichInputMentionRenderProps, 'mention'>) {
    const project = useOptionalProjectState();
    const data = mention.data as { chatId?: unknown; title?: unknown } | null;
    const chatId = typeof data?.chatId === 'string' ? data.chatId : undefined;
    const chat = chatId ? project?.chats?.get(chatId) : undefined;
    const run = chat?.orchestratorRunId ? project?.runs?.get(chat.orchestratorRunId) : undefined;

    return (
        <Chip
            data-chip
            icon={chat ? <ChatIcon chat={chat} run={run} showStatus={false} size={ICON_SIZE} /> : mentionIcon(mention)}
            title={typeof data?.title === 'string' ? data.title : undefined}
        >
            {mention.label}
        </Chip>
    );
}

/**
 * A mention inside the text: the same plate as a task chip in the chat, with what it points at as its hover title. A native title, since a chip with a tooltip
 * would be a stop of its own inside the text.
 */
export function MentionChip({ mention }: RichInputMentionRenderProps) {
    if (mention.kind === 'task') return <TaskMentionChip mention={mention} />;
    if (mention.kind === 'chat') return <ChatMentionChip mention={mention} />;
    if (mention.kind === 'quote') {
        const quote = parseQuoteReference(mention.data);
        if (quote) return <QuoteReferenceChip quote={quote} inComposer />;
    }

    const title =
        (mention.data as { title?: unknown; path?: unknown } | null)?.title ??
        (mention.data as { path?: unknown } | null)?.path;

    return (
        <Chip data-chip icon={mentionIcon(mention)} title={typeof title === 'string' ? title : undefined}>
            {mention.label}
        </Chip>
    );
}
