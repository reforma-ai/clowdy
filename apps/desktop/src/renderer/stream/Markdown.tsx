import { cn } from '@clowdy/lib';
import { type AnimateOptions, defaultRemarkPlugins, Streamdown } from 'streamdown';

import styles from './Markdown.module.css';
import { useCopyMessageSelection } from './markdown/ClipboardChip';
import { PERSON_REHYPE_PLUGINS, STREAMDOWN_OPTIONS } from './markdown/options';
import './markdown/markdown.css';

/** Phrase-sized blur: no per-word stagger, so a chunk of text lands as one piece. */
const STREAM_BLUR = { animation: 'blurIn', duration: 180, stagger: 0 } as const satisfies AnimateOptions;

/** Promote only the first Markdown block, keeping the parsed inline content and later blocks intact. */
function questionHeading() {
    return (tree: { children: { type: string; depth?: number }[] }) => {
        const first = tree.children[0];

        if (first?.type === 'paragraph') {
            first.type = 'heading';
            first.depth = 4;
        }
    };
}

const QUESTION_REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), questionHeading];

export interface MarkdownProps {
    text: string;
    /** The text is still arriving: Markdown not yet closed is drawn as if it were, a caret follows, new text fades in. */
    streaming?: boolean;
    /** What a person typed, not an agent: no raw HTML, single line breaks kept. */
    fromPerson?: boolean;
    /** A question's opening paragraph is its heading. Question text is complete, not streamed. */
    question?: boolean;
}

/** A message's text as Markdown, rendered into elements (never injected as HTML) by Streamdown, tuned for streaming. */
export function Markdown({ text, streaming = false, fromPerson = false, question = false }: MarkdownProps) {
    useCopyMessageSelection();
    return (
        <div className={cn(styles.text, fromPerson && styles.person)}>
            <Streamdown
                {...STREAMDOWN_OPTIONS}
                // Streamdown's own utility classes get this prefix, so they never clash with the app's.
                prefix="streamdown"
                className="root"
                rehypePlugins={fromPerson ? PERSON_REHYPE_PLUGINS : STREAMDOWN_OPTIONS.rehypePlugins}
                {...(question && { remarkPlugins: QUESTION_REMARK_PLUGINS })}
                disallowedElements={[]}
                mode={streaming ? 'streaming' : 'static'}
                animated={streaming ? STREAM_BLUR : false}
                isAnimating={streaming}
            >
                {text}
            </Streamdown>
        </div>
    );
}
