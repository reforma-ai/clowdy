import { CodeHighlighter } from '@clowdy/components/CodeHighlighter';
import { CopyButton } from '@clowdy/components/CopyButton';
import { MermaidDiagram } from '@clowdy/components/MermaidDiagram';
import { Show } from '@clowdy/components/Show';
import * as m from '@clowdy/i18n/messages';
import { getLanguageFromPath } from '@clowdy/lib';
import { lazy, Suspense, use, useContext } from 'react';
import { useIsCodeFenceIncomplete } from 'streamdown';

import { ChatDiagramStyleContext } from '../../../features/chats/diagramStylePreference';
import { ClipboardChip } from '../ClipboardChip';
import { chipLabelFromPath } from '../chipPath';
import { isRunnableFence, isSameCode, parseCodeFenceInfo } from '../codeCitation';
import { FileChip } from '../FileChip';
import { RunCommandButton, RunnableCommandsContext } from '../RunCommandButton';
import { sanitizeStreamdownProps } from '../sanitizeStreamdownProps';
import { PREVIEW_LANGUAGE, WIDGET_LANGUAGE, WidgetStreamingContext } from '../widgetContext';

import type { HTMLAttributes, ReactNode } from 'react';
import type { ExtraProps } from 'streamdown';
import type { PreviewBlockProps } from '../PreviewBlock';
import type { WidgetBlockProps } from '../WidgetBlock';

const WidgetBlock = lazy(() =>
    import('../WidgetBlock').catch(() => ({ default: ({ fallback }: WidgetBlockProps) => fallback }))
);
const PreviewBlock = lazy(() =>
    import('../PreviewBlock').catch(() => ({ default: ({ fallback }: PreviewBlockProps) => fallback }))
);

type StreamdownCodeProps = Omit<ExtraProps, keyof ExtraProps> &
    HTMLAttributes<HTMLElement> & {
        className?: string;
        children?: ReactNode;
        onScroll?: unknown;
        /** What stands after the language in the opening fence. */
        metastring?: string;
    };

/** Fenced code: a block with a language is highlighted as it is; one that names a file (` ```src/a.ts ` or ` ```12:20:src/a.ts `) gets the file's chip over it and its line numbers; a command the agent marked (` ```bash run `) can be run. */
export function StreamdownCodeBlock(props: ExtraProps) {
    const widgetStreaming = useContext(WidgetStreamingContext);
    const chatLook = useContext(ChatDiagramStyleContext);
    const incomplete = useIsCodeFenceIncomplete();
    const {
        className,
        children,
        metastring,
        onScroll: _onScroll,
        ...rest
    } = sanitizeStreamdownProps(props) as StreamdownCodeProps;
    const { allowed, unclosed } = use(RunnableCommandsContext);
    const parsed = parseCodeFenceInfo(className);
    // Markdown adds a line feed to fenced code. Keep the snippet's original whitespace for copying.
    const code = (children?.toString() ?? '').replace(/\n$/, '');
    const file = parsed.kind === 'file' ? parsed : undefined;
    const language = file ? getLanguageFromPath(file.path) : parsed.kind === 'language' ? parsed.language : 'text';
    const lines = file?.startLine != null && file.endLine != null ? `${file.startLine}-${file.endLine}` : undefined;

    // Half a command must not run: the rest is still arriving, or never came.
    const isWhole = unclosed === undefined || !isSameCode(unclosed, code);
    const isRunnable = allowed && isWhole && !file && code.trim() !== '' && isRunnableFence(language, metastring);

    if (language === 'mermaid' && !file) {
        return (
            <div data-streamdown="code-block">
                <MermaidDiagram source={code} chatLook={chatLook}>
                    <CodeHighlighter language="mermaid" code={code} />
                </MermaidDiagram>
            </div>
        );
    }

    const source = (
        <div data-streamdown="code-block">
            <Show when={file}>
                {cited => (
                    <div data-streamdown="code-block-header">
                        <ClipboardChip
                            mention={{
                                id: `file:${cited.path}`,
                                label: chipLabelFromPath(cited.path),
                                kind: 'file',
                                trigger: '@',
                                data: { path: cited.path },
                            }}
                            suffix={lines ? ` (${lines})` : undefined}
                        >
                            <FileChip path={cited.path} lines={lines} />
                        </ClipboardChip>
                    </div>
                )}
            </Show>

            <CodeHighlighter
                data-streamdown="code-block-body"
                className={className}
                collapseThresholdLines={24}
                language={language}
                code={code}
                dedent
                showLineNumbers={lines !== undefined}
                startingLineNumber={file?.startLine}
                {...rest}
            />
            {isRunnable && <RunCommandButton command={code} />}
            {code !== '' && (
                <CopyButton
                    data-code-copy
                    value={code}
                    size="xs"
                    variant="ghost"
                    color="secondary"
                    tooltip={m.desktop_conversation_copy_code()}
                    aria-label={m.desktop_conversation_copy_code()}
                />
            )}
        </div>
    );

    if (widgetStreaming === null || !code.trim()) return source;

    if (language === PREVIEW_LANGUAGE) {
        const previewSource = incomplete ? code.replace(/(?:^|\n) {0,3}(?:`+|~+)[ \t]*$/, '') : code;

        return (
            <div data-streamdown="preview">
                <Suspense fallback={null}>
                    <PreviewBlock source={previewSource} streaming={widgetStreaming && incomplete} fallback={source} />
                </Suspense>
            </div>
        );
    }

    if (language !== WIDGET_LANGUAGE) return source;

    // While a closing fence is arriving, Markdown briefly treats its backticks or tildes as part of the code.
    // OpenDIL accepts only source that grows, so hold that last line until Markdown knows where it belongs.
    const widgetSource = incomplete ? code.replace(/(?:^|\n) {0,3}(?:`+|~+)[ \t]*$/, '') : code;

    return (
        <div data-streamdown="widget">
            <Suspense fallback={null}>
                <WidgetBlock source={widgetSource} streaming={widgetStreaming && incomplete} fallback={source} />
            </Suspense>
        </div>
    );
}
