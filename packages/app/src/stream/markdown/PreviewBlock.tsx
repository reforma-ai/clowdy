import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Expand } from '@clowdy/icons/12';
import { useMemo, useState } from 'react';

import { LiveMockup, OptionPreviewDialog } from '../OptionPreviews';
import styles from './PreviewBlock.module.css';

import type { ReactNode } from 'react';

/** Maximum height of an inline HTML preview in the chat stream; taller mockups scroll inside or expand to the modal. */
const INLINE_MAX_HEIGHT = 560;
const INLINE_INITIAL_HEIGHT = 120;

export interface PreviewBlockProps {
    source: string;
    streaming: boolean;
    fallback: ReactNode;
}

/** Pulls a short heading from the preview HTML when present, for the expanded modal title and frame label. */
function extractPreviewTitle(html: string): string | undefined {
    const match = html.match(/<(?:title|h1|h2)\b[^>]*>([\s\S]*?)<\/(?:title|h1|h2)>/i);
    const plain = match?.[1]
        ?.replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return plain && plain.length <= 80 ? plain : undefined;
}

export default function PreviewBlock({ source, streaming, fallback }: PreviewBlockProps): ReactNode {
    const [openId, setOpenId] = useState<string>();
    const html = useMemo(() => source.replace(/^\s*<!--[\s\S]*?-->\s*/g, ''), [source]);
    const label = useMemo(() => extractPreviewTitle(html) ?? m.desktop_conversation_preview(), [html]);
    const options = useMemo(() => [{ id: 'preview', label, preview: html, recommended: false }], [label, html]);

    if (!html.trim()) return fallback;

    if (streaming) {
        return (
            <div className={styles.plate} data-slot="chat-preview" data-streaming="">
                <div className={styles.loading}>
                    <Text variant="sm" color="secondary">
                        {m.desktop_conversation_preview_loading()}
                    </Text>
                </div>
            </div>
        );
    }

    return (
        <div className={styles.plate} data-slot="chat-preview">
            <LiveMockup
                label={label}
                preview={html}
                viewport={INLINE_MAX_HEIGHT}
                initialHeight={INLINE_INITIAL_HEIGHT}
            />
            <Button
                type="button"
                size="xs"
                variant="bordered"
                iconOnly
                className={styles.expand}
                aria-label={m.desktop_connections_expand_preview()}
                tooltip={m.desktop_conversation_option_preview_open_short()}
                onPress={() => setOpenId('preview')}
            >
                <Expand />
            </Button>
            <OptionPreviewDialog options={options} openId={openId} onOpenChange={setOpenId} forceHtml />
        </div>
    );
}
