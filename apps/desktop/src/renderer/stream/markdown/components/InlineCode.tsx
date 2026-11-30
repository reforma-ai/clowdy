import { observer } from 'mobx-react-lite';
import { use, useEffect, useState } from 'react';

import { SkillChip } from '../../../features/chats/MentionChip';
import { currentPlace } from '../../../features/sidePanel/currentPlace';
import { useProjectState, useProjectUi, useRootStore } from '../../../stores';
import { StreamLinksContext } from '../../StreamLinks';
import { ChatReferenceChip } from '../ChatReferenceChip';
import { isFilePathLike, normalizeFileReferencePath } from '../codeCitation';
import { FileChip } from '../FileChip';
import { isExplicitSpacedPath, isSpacedPathCandidate, pathExists } from '../pathCandidate';
import { sanitizeStreamdownProps } from '../sanitizeStreamdownProps';
import { TaskKeyChip } from '../TaskKeyChip';

import type { ComponentProps } from 'react';
import type { ExtraProps } from 'streamdown';

type StreamdownInlineCodeProps = ComponentProps<'code'> & ExtraProps;

/** Inline backtick code: a chat, task, project path or skill becomes a chip if it can be resolved. */
export function StreamdownInlineCode(props: StreamdownInlineCodeProps) {
    const { children, ...rest } = sanitizeStreamdownProps(props);
    const { taskOfKey, skillOfName, chatOfId } = use(StreamLinksContext);
    const text = children?.toString() ?? '';
    const chat = text.startsWith('chat:') ? chatOfId?.(text.slice(5)) : undefined;

    if (chat) {
        return (
            <span data-streamdown="inline-code-chip">
                <ChatReferenceChip chat={chat} />
            </span>
        );
    }

    const task = taskOfKey?.(text.trim());

    if (task) {
        return (
            <span data-streamdown="inline-code-chip">
                <TaskKeyChip task={task} />
            </span>
        );
    }

    const skill = text.startsWith('/') ? skillOfName?.(text.slice(1)) : undefined;

    if (skill) {
        return (
            <span data-streamdown="inline-code-chip">
                <SkillChip name={skill.name} description={skill.description} />
            </span>
        );
    }

    const path = normalizeFileReferencePath(text);

    if (isFilePathLike(path)) {
        return (
            <span data-streamdown="inline-code-chip">
                <FileChip path={path} />
            </span>
        );
    }

    if (isExplicitSpacedPath(text, path)) {
        return (
            <span data-streamdown="inline-code-chip">
                <FileChip path={path} />
            </span>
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
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const place = currentPlace(project, ui);
    const key = JSON.stringify([project.id, place.folder.id, place.workspace?.id, path]);
    const [found, setFound] = useState<string>();
    useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const lookup = async () => {
            const location = { folderId: place.folder.id, workspaceId: place.workspace?.id };
            const exists = await pathExists(root.transport, project.id, location, path, controller.signal);
            if (controller.signal.aborted) return;
            if (exists === undefined) {
                timer = setTimeout(() => void lookup(), 250);
                return;
            }
            // When the first word is also a rooted path, the text may be a command with arguments.
            const command = exists && path.match(/^((?:\/|\.\.?[/\\]|~[/\\]|[A-Za-z]:[/\\])[^\s]+)\s+[^/\\]+$/);
            if (command) {
                const executable = await pathExists(
                    root.transport,
                    project.id,
                    location,
                    command[1]!,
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
    }, [root.transport, project.id, place.folder.id, place.workspace?.id, path, key]);
    if (found === key)
        return (
            <span data-streamdown="inline-code-chip">
                <FileChip path={path} />
            </span>
        );
    return (
        <code data-streamdown="inline-code" {...codeProps}>
            {children}
        </code>
    );
});
