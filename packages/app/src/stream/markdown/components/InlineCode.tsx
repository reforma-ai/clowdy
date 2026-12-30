import { observer } from 'mobx-react-lite';
import { Fragment, isValidElement, use, useEffect, useState } from 'react';

import { usePlaceTransport } from '../../../daemon/usePlaceTransport';
import {
    ATTACHMENT_REFERENCE,
    CHAT_REFERENCE,
    COMMENT_REFERENCE,
    QUOTE_REFERENCE,
} from '../../../features/chats/attachmentReferences';
import { quoteMention } from '../../../features/chats/codeQuote';
import { SkillChip } from '../../../features/chats/MentionChip';
import { currentPlace, placePath } from '../../../features/sidePanel/currentPlace';
import { useProjectState, useProjectUi } from '../../../stores';
import { StreamLinksContext } from '../../StreamLinks';
import { pathForCheckout } from '../../toolView';
import {
    AnnotationReference,
    AnnotationReferences,
    AttachmentReference,
    AttachmentReferences,
} from '../AttachmentReferences';
import { ChatReferenceChip } from '../ChatReferenceChip';
import { ClipboardChip } from '../ClipboardChip';
import { chipLabelFromPath } from '../chipPath';
import { hasPathEllipsis, isFilePathLike, normalizeFileReferencePath } from '../codeCitation';
import { FileChip } from '../FileChip';
import { isExplicitSpacedPath, isSpacedPathCandidate, pathExists } from '../pathCandidate';
import { QuoteReferenceChip, QuoteReferences } from '../QuoteReferenceChip';
import { sanitizeStreamdownProps } from '../sanitizeStreamdownProps';
import { TaskKeyChip } from '../TaskKeyChip';

import type { ComponentProps, ReactNode } from 'react';
import type { ExtraProps } from 'streamdown';

function plainText(node: ReactNode): string {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(plainText).join('');
    if (isValidElement<{ children?: ReactNode }>(node)) return plainText(node.props.children);
    return '';
}

type StreamdownInlineCodeProps = ComponentProps<'code'> &
    ExtraProps & {
        'data-chat-link'?: string;
        'data-file-link'?: string;
        'data-lines'?: string;
    };

/** Inline backtick code: a chat, task, project path or skill becomes a chip if it can be resolved. */
export function StreamdownInlineCode(props: StreamdownInlineCodeProps) {
    const {
        children,
        'data-chat-link': dataChatLink,
        'data-file-link': dataFileLink,
        'data-lines': dataLines,
        ...rest
    } = sanitizeStreamdownProps(props);
    const { taskOfKey, skillOfName, chatOfId, machineContentUnavailable } = use(StreamLinksContext);
    const attachments = use(AttachmentReferences);
    const annotations = use(AnnotationReferences);
    const quotes = use(QuoteReferences);
    const text = plainText(children);
    const lines = typeof dataLines === 'string' && dataLines ? dataLines : undefined;
    const relativeFileLink = dataFileLink === 'relative';
    const fileLink = dataFileLink === 'true' || relativeFileLink;
    const renderReferenceToken = (token: string) => {
        if (annotations && COMMENT_REFERENCE.test(token)) {
            const index = annotations.findIndex(item => item.id === token.slice('browser-comment:'.length));
            if (index >= 0) return <AnnotationReference annotation={annotations[index]!} index={index} />;
        }
        if (attachments && ATTACHMENT_REFERENCE.test(token)) return <AttachmentReference text={token} />;
        if (quotes && QUOTE_REFERENCE.test(token)) {
            const quote = quotes.find(item => item.id === token.slice('quote:'.length));
            if (quote) {
                return (
                    <ClipboardChip mention={quoteMention(quote)}>
                        <QuoteReferenceChip quote={quote} />
                    </ClipboardChip>
                );
            }
        }
        const target = chatOfId?.(token.trim());
        if (target) {
            return (
                <ClipboardChip
                    mention={{
                        id: `chat:${target.id}`,
                        label: target.title,
                        kind: 'chat',
                        trigger: '@',
                        data: { chatId: target.id, title: target.title },
                    }}
                >
                    <ChatReferenceChip chat={target} />
                </ClipboardChip>
            );
        }
        return undefined;
    };

    if (!dataChatLink && !dataFileLink && text.includes('``')) {
        const tokens = text.split('``');
        if (
            tokens.every(
                token =>
                    COMMENT_REFERENCE.test(token) ||
                    ATTACHMENT_REFERENCE.test(token) ||
                    QUOTE_REFERENCE.test(token) ||
                    CHAT_REFERENCE.test(token)
            )
        ) {
            const rendered = tokens.map(renderReferenceToken);
            if (rendered.some(node => node !== undefined)) {
                return (
                    <>
                        {rendered.map((node, index) => (
                            <Fragment key={index}>
                                {index > 0 && ' '}
                                {node ?? (
                                    <code data-streamdown="inline-code" {...rest}>
                                        {tokens[index]}
                                    </code>
                                )}
                            </Fragment>
                        ))}
                    </>
                );
            }
        }
    }

    if (annotations && text.startsWith('browser-comment:')) {
        const index = annotations.findIndex(item => item.id === text.slice('browser-comment:'.length));
        if (index >= 0) return <AnnotationReference annotation={annotations[index]!} index={index} />;
    }
    if (attachments && ATTACHMENT_REFERENCE.test(text)) return <AttachmentReference text={text} />;
    if (quotes && text.startsWith('quote:')) {
        const quote = quotes.find(item => item.id === text.slice('quote:'.length));
        if (quote) {
            return (
                <ClipboardChip mention={quoteMention(quote)}>
                    <QuoteReferenceChip quote={quote} />
                </ClipboardChip>
            );
        }
    }
    const chatLinkId = typeof dataChatLink === 'string' ? dataChatLink.trim() : '';
    const chat = chatOfId?.(chatLinkId || text.trim());

    if (chat) {
        return (
            <ClipboardChip
                mention={{
                    id: `chat:${chat.id}`,
                    label: chat.title,
                    kind: 'chat',
                    trigger: '@',
                    data: { chatId: chat.id, title: chat.title },
                }}
            >
                <ChatReferenceChip chat={chat} />
            </ClipboardChip>
        );
    }

    if (chatLinkId) return <>{children}</>;

    const task = taskOfKey?.(text.trim());

    if (task) {
        return (
            <ClipboardChip
                mention={{
                    id: `task:${task.key}`,
                    label: task.key,
                    kind: 'task',
                    trigger: '@',
                    data: { key: task.key, title: task.title },
                }}
            >
                <TaskKeyChip task={task} />
            </ClipboardChip>
        );
    }

    const skill = text.startsWith('/') ? skillOfName?.(text.slice(1)) : undefined;

    if (skill) {
        return (
            <ClipboardChip
                mention={{
                    id: `skill:${skill.name}`,
                    label: `/${skill.name}`,
                    kind: 'command',
                    trigger: '/',
                    data: { name: skill.name },
                }}
            >
                <SkillChip name={skill.name} description={skill.description} />
            </ClipboardChip>
        );
    }

    const path = relativeFileLink ? text : normalizeFileReferencePath(text);
    if (machineContentUnavailable || (!fileLink && hasPathEllipsis(path)))
        return (
            <code data-streamdown="inline-code" {...rest}>
                {children}
                {relativeFileLink && lines && `:${lines}`}
            </code>
        );

    if (fileLink || isFilePathLike(path) || isExplicitSpacedPath(text, path)) {
        const firstLine = relativeFileLink && lines ? Number(lines.split('-', 1)[0]) : 0;
        return (
            <ClipboardChip
                mention={{
                    id: `file:${path}`,
                    label: chipLabelFromPath(path),
                    kind: 'file',
                    trigger: '@',
                    data: { path },
                }}
                suffix={lines ? ` (${lines})` : undefined}
            >
                <FileChip
                    path={path}
                    lines={lines}
                    isWritten={!fileLink}
                    selectLine={Number.isSafeInteger(firstLine) && firstLine > 0 ? firstLine : undefined}
                />
            </ClipboardChip>
        );
    }

    if (isSpacedPathCandidate(path)) {
        return (
            <CandidateCode path={path} codeProps={rest}>
                {children}
            </CandidateCode>
        );
    }

    return (
        <code data-streamdown="inline-code" {...rest}>
            {children}
        </code>
    );
}

/** Ambiguous inline code stays code until the chat's own daemon confirms the whole path exists. */
const CandidateCode = observer(function CandidateCode({
    path,
    codeProps,
    children,
}: {
    path: string;
    codeProps: ComponentProps<'code'>;
    children: React.ReactNode;
}) {
    const project = useProjectState();
    const ui = useProjectUi();
    const place = currentPlace(project, ui);
    const checkout = placePath(place);
    const transport = usePlaceTransport({ projectId: project.id, workspaceId: place.workspace?.id });
    const key = JSON.stringify([project.id, place.folder.id, place.workspace?.id, path]);
    const [found, setFound] = useState<string>();
    useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const lookup = async () => {
            const location = { folderId: place.folder.id, workspaceId: place.workspace?.id };
            const exists = await pathExists(
                transport,
                project.id,
                location,
                pathForCheckout(path, checkout),
                controller.signal
            );
            if (controller.signal.aborted) return;
            if (exists === undefined) {
                timer = setTimeout(() => void lookup(), 250);
                return;
            }
            // When the first word is also a rooted path, the text may be a command with arguments.
            const command = exists && path.match(/^((?:\/|\.\.?[/\\]|~[/\\]|[A-Za-z]:[/\\])[^\s]+)\s+[^/\\]+$/);
            if (command) {
                const executable = await pathExists(
                    transport,
                    project.id,
                    location,
                    pathForCheckout(command[1]!, checkout),
                    controller.signal
                );
                if (controller.signal.aborted) return;
                if (executable === undefined) {
                    timer = setTimeout(() => void lookup(), 250);
                    return;
                }
                if (executable === 'file') {
                    setFound(undefined);
                    return;
                }
            }
            setFound(exists ? key : undefined);
        };
        void lookup();
        return () => {
            controller.abort();
            if (timer !== undefined) clearTimeout(timer);
        };
    }, [transport, project.id, place.folder.id, place.workspace?.id, checkout, path, key]);
    if (found === key)
        return (
            <ClipboardChip
                mention={{
                    id: `file:${path}`,
                    label: chipLabelFromPath(path),
                    kind: 'file',
                    trigger: '@',
                    data: { path },
                }}
            >
                <FileChip path={path} isWritten />
            </ClipboardChip>
        );
    return (
        <code data-streamdown="inline-code" {...codeProps}>
            {children}
        </code>
    );
});
