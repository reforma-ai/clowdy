import * as m from '@clowdy/i18n/messages';
import { useCallback, useMemo, useState } from 'react';

import styles from './SharedImages.module.css';
import { ToolImage } from './ToolCard';

import type { LightboxImage } from '@clowdy/components/Lightbox';
import type { StreamItem } from '@clowdy/protocol';

/** Shared screenshots and images from consecutive `chat_share_image` calls, laid out horizontally with shared Lightbox navigation. */
export function SharedImages({ items }: { items: StreamItem[] }) {
    const entries = useMemo(
        () =>
            items.flatMap(item => {
                if (item.body.kind !== 'tool' || !item.body.images?.[0]) return [];
                const title = (item.body.input as { title?: unknown } | null)?.title;
                const label = typeof title === 'string' && title ? title : undefined;
                return [{ item, image: item.body.images[0], label }];
            }),
        [items]
    );
    const [sources, setSources] = useState<Record<string, string>>({});
    const onSourceChange = useCallback((key: string, src?: string) => {
        setSources(current => {
            if (current[key] === src) return current;
            const next = { ...current };
            if (src) next[key] = src;
            else delete next[key];
            return next;
        });
    }, []);

    const gallery = useMemo<LightboxImage[]>(
        () =>
            entries.flatMap(({ item, image, label }, index) => {
                const src = sources[JSON.stringify([item.runId, item.id, image.id, 0])];
                return src ? [{ src, alt: label ?? m.desktop_action_screenshot({ number: index + 1 }) }] : [];
            }),
        [entries, sources]
    );

    if (entries.length === 0) return null;

    return (
        <div
            className={styles.gallery}
            data-shared-images=""
            data-count={entries.length}
            data-multi={entries.length > 1 ? '' : undefined}
        >
            {entries.map(({ item, image, label }, index) => (
                <ToolImage
                    key={item.id}
                    image={image}
                    item={item}
                    index={0}
                    preview={label ?? m.desktop_action_screenshot({ number: index + 1 })}
                    gallery={gallery.length > 1 ? gallery : undefined}
                    onSourceChange={onSourceChange}
                />
            ))}
        </div>
    );
}
