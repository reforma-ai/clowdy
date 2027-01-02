import { Box } from '@clowdy/components/Box';
import { Marker, MarkerContent } from '@clowdy/components/Marker';
import * as m from '@clowdy/i18n/messages';
import { SHARE_IMAGE_TOOL } from '@clowdy/protocol';
import { Fragment, useEffect, useMemo, useState } from 'react';

import { i18nDaemon } from '../shared/i18nDaemon';
import { ApprovalCard } from './ApprovalCard';
import { AssistantMessage } from './AssistantMessage';
import { BrowserSitePreview } from './BrowserSitePreview';
import { browserNavigationUrl, browserPageTabId, browserPageTitle } from './browserTool';
import { CompactionLine } from './CompactionLine';
import { COMPACT_TOOL } from './compaction';
import { EditMessage } from './EditMessage';
import { ErrorLine } from './ErrorLine';
import { McpAuthCard, type McpAuthCardProps, McpSignedInLine } from './McpAuthCard';
import { NoteLine } from './NoteLine';
import { QuestionCard } from './QuestionCard';
import { ReasoningLine } from './ReasoningLine';
import { SharedImages } from './SharedImages';
import { SubagentCard } from './SubagentCard';
import { isSubagentTool } from './subagents';
import { ThreadMessageCard, ThreadNoticeCards } from './ThreadCards';
import { ToolCard, ToolImage, ToolImages } from './ToolCard';
import { ToolGroup } from './ToolGroup';
import { automationLine, autopilotLine, ciLine, eventLine, workflowLine } from './threadMessages';
import { groupToolRuns, type ItemBlock, type StreamBlock } from './turns';
import { UserBubble } from './UserBubble';
import { ViewedImages } from './ViewedImages';
import { Worked } from './Worked';
import { WorkspaceSetupCard } from './WorkspaceSetupCard';
import { isWorkspaceSetup } from './workspaceSetup';

import type { ApprovalDecision, QuestionEntryAnswerInput, QuestionNoteInput, StreamItem } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { MessageActionsConfig, MessageActionsShow } from './MessageActions';
import type { StreamEditing, StreamMessageActions } from './StreamView';

/**
 * What every row of a stream shares: the handlers and the state of the page around it. `StreamView` keeps it stable while they stay, so a row
 * draws again only when its own item changes, and a streamed chunk draws only the message it lands in.
 */
export interface StreamRowContext {
    messageActions?: StreamMessageActions;
    editing?: StreamEditing;
    onAnswer?: (
        questionId: string,
        answer: string,
        attachmentIds?: string[],
        note?: QuestionNoteInput
    ) => boolean | void | Promise<boolean | void>;
    onAnswerQuestions?: (
        questionId: string,
        answers: Record<string, QuestionEntryAnswerInput>,
        note?: QuestionNoteInput
    ) => boolean | void | Promise<boolean | void>;
    onDecide?: (approvalId: string, decision: ApprovalDecision) => void | Promise<void>;
    onMcpSignIn?: McpAuthCardProps['onSignIn'];
    errorAction?: (item: StreamItem) => ReactNode;
    setupActions?: (item: StreamItem) => ReactNode;
    active: boolean;
    childCalls?: ReadonlySet<string>;
}

/** One item of the stream. `show` is when the row of actions under a message shows; none for an item that has no row. */
export function StreamRow({
    item,
    answer = false,
    animateEntry = false,
    breakout = false,
    show,
    context,
}: {
    item: StreamItem;
    answer?: boolean;
    animateEntry?: boolean;
    breakout?: boolean;
    show?: MessageActionsShow;
    context: StreamRowContext;
}) {
    const actions = useMemo(
        () => (show === undefined ? undefined : rowActions(item, answer, show, context)),
        [item, answer, show, context]
    );
    const { body } = item;
    const { editing, active, onAnswer, onAnswerQuestions, onDecide, onMcpSignIn, errorAction, setupActions } = context;

    switch (body.kind) {
        case 'user':
            // A message another thread wrote, or threads that stopped, is a card: the person did not write it.
            if (body.from?.kind === 'thread' || body.from?.kind === 'chat')
                return (
                    <ThreadMessageCard
                        turn={item.id}
                        chatId={body.from.chatId}
                        title={body.from.title}
                        text={body.text}
                    />
                );

            if (body.from?.kind === 'threadNotice')
                return <ThreadNoticeCards turn={item.id} threads={body.from.threads} />;

            // What the daemon itself told the orchestrator: a quiet line that says why, and opens to the words the agent got.
            if (body.from?.kind === 'autopilot')
                return <NoteLine text={autopilotLine(body.from)} at={item.at} details={body.text} />;

            // A workflow run that ended: one plain line, the run's details are what the agent was told.
            if (body.from?.kind === 'workflow') return <NoteLine text={workflowLine(body.from)} at={item.at} />;

            // What an automation sent to the chat: one quiet line naming the automation and step, opening to the words the agent got.
            if (body.from?.kind === 'automation')
                return <NoteLine text={automationLine(body.from)} at={item.at} details={body.text} />;

            // CI that ended: one plain line, since the card shows it and the rest is for the agent.
            if (body.from?.kind === 'ci') return <NoteLine text={ciLine(body.from)} at={item.at} />;

            // What somebody wrote in a connected service: who and where, opening to their words.
            if (body.from?.kind === 'event')
                return <NoteLine text={eventLine(body.from)} at={item.at} details={body.text} />;

            // MCP OAuth sign-in continuation: one compact tool-style row, never a second card or separator.
            if (body.from?.kind === 'mcpAuth') return <McpSignedInLine serverName={body.from.serverName} />;

            if (editing?.itemId === item.id)
                return (
                    <EditMessage turn={item.id} onCancel={editing.onCancel}>
                        {editing.editor}
                    </EditMessage>
                );

            return (
                <UserBubble
                    animateEntry={animateEntry}
                    turn={item.id}
                    text={body.text}
                    reply={body.reply}
                    attachments={body.attachments}
                    annotations={body.annotations}
                    quotes={body.quotes}
                    author={body.author}
                    at={item.at}
                    actions={actions}
                />
            );
        case 'assistant':
            return (
                <AssistantMessage
                    itemId={item.id}
                    text={body.text}
                    streaming={!body.done}
                    at={item.at}
                    actions={actions}
                    breakoutTables={breakout}
                />
            );
        case 'reasoning':
            return <ReasoningLine body={body} />;
        case 'session-handoff':
            return (
                <Marker variant="separator" role="status">
                    <MarkerContent>
                        {body.reason === 'provider'
                            ? m.desktop_conversation_handed_off_to_provider({ provider: body.providerName })
                            : body.reason === 'compact'
                              ? m.desktop_conversation_context_compacted_in_fresh_session()
                              : m.desktop_conversation_context_refreshed_after_inactivity()}
                    </MarkerContent>
                </Marker>
            );
        case 'tool':
            if (body.name === SHARE_IMAGE_TOOL && body.images?.[0]) {
                const title = (body.input as { title?: unknown } | null)?.title;
                return (
                    <Box paddingX="sm" align="start">
                        <ToolImage
                            image={body.images[0]}
                            item={item}
                            index={0}
                            preview={typeof title === 'string' && title ? title : true}
                        />
                    </Box>
                );
            }

            // A call that started a sub-agent is that agent's card, a compaction is a quiet line of its own; every other call is a tool line.
            if (
                body.name === COMPACT_TOOL ||
                isSubagentTool(body.name) ||
                context.childCalls?.has(`${item.runId}:${body.toolCallId}`)
            ) {
                return (
                    <>
                        {body.name === COMPACT_TOOL ? (
                            <CompactionLine call={body} active={active} />
                        ) : (
                            <SubagentCard call={body} active={active} parentRunId={item.runId} />
                        )}
                        <ToolImages call={body} item={item} />
                    </>
                );
            }

            if (isWorkspaceSetup(body))
                return <WorkspaceSetupCard call={body} active={active} actions={setupActions?.(item)} />;

            {
                const url = browserNavigationUrl(body);
                if (url) return <BrowserNavigationRow url={url} item={item} call={body} />;
            }

            return <ToolCard call={body} item={item} />;
        case 'note':
            return <NoteLine text={body.text} at={item.at} />;
        case 'question':
            return (
                <QuestionCard
                    question={body}
                    itemId={item.id}
                    at={item.at}
                    onAnswer={onAnswer && ((...args) => onAnswer(body.questionId, ...args))}
                    onAnswerQuestions={onAnswerQuestions && ((...args) => onAnswerQuestions(body.questionId, ...args))}
                />
            );
        case 'approval':
            return (
                <ApprovalCard
                    approval={body}
                    onDecide={onDecide && (decision => onDecide(body.approvalId, decision))}
                />
            );
        case 'mcp_auth':
            return <McpAuthCard auth={body} onSignIn={onMcpSignIn} />;
        case 'error':
            return <ErrorLine text={i18nDaemon(body.text, body.textMessage)} action={errorAction?.(item)} />;
    }
}

/** The card of a site the call opened. It stands for the call: its page, its address and the way to open it. */
function BrowserNavigationRow({
    url,
    item,
    call,
}: {
    url: string;
    item: StreamItem;
    call: Extract<StreamItem['body'], { kind: 'tool' }>;
}) {
    const more = (call.images?.length ?? 0) > 1 || Boolean(call.imageError);
    return (
        <>
            <BrowserSitePreview
                url={url}
                title={browserPageTitle(call)}
                tabId={browserPageTabId(call)}
                runId={item.runId}
                browserHost={
                    (call.input as { browserHost?: unknown } | undefined)?.browserHost === 'hosted'
                        ? 'hosted'
                        : undefined
                }
                image={call.images?.[0] && <ToolImage image={call.images[0]} item={item} index={0} thumbnail plain />}
            />
            {more && <ToolImages call={call} item={item} skipFirstImage />}
        </>
    );
}

/** The work of a finished turn under its "Worked for" line. The tool runs are grouped only when the block changes, and `Worked` mounts them only while open. */
export function WorkedRow({
    block,
    context,
    reveal,
    turn,
}: {
    block: Extract<StreamBlock, { kind: 'worked' }>;
    context: StreamRowContext;
    reveal?: boolean;
    turn?: string;
}) {
    const [open, setOpen] = useState(reveal === true);
    useEffect(() => {
        if (reveal) setOpen(true);
    }, [reveal]);

    return (
        <Worked label={block.label} open={open} onOpenChange={setOpen} turn={turn}>
            {groupToolRuns(
                block.items.map((item): ItemBlock => ({ kind: 'item', item })),
                context.childCalls
            ).map(part =>
                part.kind === 'imageViews' ? (
                    <ViewedImages key={part.key} items={part.items} />
                ) : part.kind === 'sharedImages' ? (
                    <SharedImages key={part.key} items={part.items} />
                ) : part.kind === 'tools' ? (
                    <ToolGroup
                        key={part.key}
                        items={part.items}
                        active={context.active}
                        childCalls={context.childCalls}
                    />
                ) : (
                    <Fragment key={part.item.id}>
                        <StreamRow item={part.item} context={context} />
                    </Fragment>
                )
            )}
        </Worked>
    );
}

/** The row under a message: what `messageActions` offers for this item. A reply names who wrote the message, and a fork and an edit the item they are made at. */
function rowActions(
    item: StreamItem,
    answer: boolean,
    show: MessageActionsShow,
    { messageActions = {}, editing }: StreamRowContext
): MessageActionsConfig {
    const {
        onFork,
        forkingId,
        onHandoff,
        ownAgent,
        onEdit,
        editBusy,
        onReply,
        onSideChat,
        onQuote: _onQuote,
        ...shared
    } = messageActions;
    const { id, canFork, canEdit, body } = item;
    const actions: MessageActionsConfig = { ...shared, show };

    // The reply says who wrote the message: the person, or the agent whose answer it is.
    if (onReply)
        actions.onReply = text => onReply({ role: body.kind === 'user' ? 'user' : 'assistant', text, itemId: id });
    if (onSideChat && answer && body.kind === 'assistant') actions.onSideChat = () => onSideChat(id, body.text);

    if (onFork && canFork && answer) {
        actions.onFork = () => onFork(id);

        if (onHandoff) actions.onHandoff = () => onHandoff(id);

        if (forkingId !== undefined) actions.forkState = forkingId === id ? 'pending' : 'blocked';
    } else if (onHandoff && ownAgent && answer) {
        // Without a rewind point the session cannot fork, so offer the only remaining action directly without a choice menu.
        actions.onHandoff = () => onHandoff(id);
    }

    // One message is edited at a time: while its frame is open the others offer no Edit. None while the agent works either: a button that cannot be pressed is only noise.
    if (onEdit && canEdit && body.kind === 'user' && !editing && !editBusy) actions.onEdit = () => onEdit(id);

    return actions;
}
