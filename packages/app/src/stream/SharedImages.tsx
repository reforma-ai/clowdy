import { Scrollable } from '@clowdy/components/Scrollable';
import * as m from '@clowdy/i18n/messages';
import { type CSSProperties, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { usePlaceTransport } from '../daemon/usePlaceTransport';
import styles from './SharedImages.module.css';
import { ToolImage } from './ToolCard';

import type { LightboxImage } from '@clowdy/components/Lightbox';
import type { StreamItem } from '@clowdy/protocol';

export const SHARED_IMAGE_MAX_HEIGHT = 180;
export const SHARED_IMAGE_MIN_HEIGHT = 50;
const SHARED_IMAGE_GAP = 8;
const SHARED_IMAGE_BORDER = 2;
const SHARED_IMAGE_MAX_WIDTH = 320;

/**
 * Picks the largest shared row height in [50, 180] px so every image fits on one horizontal row
 * without wrapping. Clamps at 50 px when too many images remain, handing overflow to horizontal scroll.
 */
export function fitSharedRowHeight(ratios: readonly number[], availableWidth: number, gap = SHARED_IMAGE_GAP): number {
    if (ratios.length <= 1 || !Number.isFinite(availableWidth) || availableWidth <= 0) return SHARED_IMAGE_MAX_HEIGHT;

    const maxTileWidth = Math.min(availableWidth, SHARED_IMAGE_MAX_WIDTH);
    const fixedWidth = (ratios.length - 1) * gap + ratios.length * SHARED_IMAGE_BORDER;
    const widthAt = (height: number) =>
        fixedWidth + ratios.reduce((sum, ratio) => sum + Math.min(height * ratio, maxTileWidth), 0);

    if (widthAt(SHARED_IMAGE_MAX_HEIGHT) <= availableWidth) return SHARED_IMAGE_MAX_HEIGHT;
    if (widthAt(SHARED_IMAGE_MIN_HEIGHT) >= availableWidth) return SHARED_IMAGE_MIN_HEIGHT;

    let low = SHARED_IMAGE_MIN_HEIGHT;
    let high = SHARED_IMAGE_MAX_HEIGHT;

    for (let step = 0; step < 14; step++) {
        const mid = (low + high) / 2;
        if (widthAt(mid) <= availableWidth) low = mid;
        else high = mid;
    }

    return Math.max(SHARED_IMAGE_MIN_HEIGHT, Math.floor(low));
}

/** Shared screenshots and images from consecutive `chat_share_image` calls, laid out on one horizontal row with shared Lightbox navigation. */
export function SharedImages({ items }: { items: StreamItem[] }) {
    const transport = usePlaceTransport();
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
    const containerRef = useRef<HTMLDivElement>(null);
    const [availableWidth, setAvailableWidth] = useState(0);
    const [sources, setSources] = useState<Record<string, string>>({});
    const [dimensions, setDimensions] = useState<Record<string, { width: number; height: number }>>({});

    useLayoutEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        const update = () => {
            const { paddingInlineStart, paddingInlineEnd } = getComputedStyle(container);
            setAvailableWidth(container.clientWidth - parseFloat(paddingInlineStart) - parseFloat(paddingInlineEnd));
        };
        update();

        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(update);
        observer.observe(container);
        return () => observer.disconnect();
    }, []);

    const onSourceChange = useCallback((key: string, src?: string) => {
        setSources(current => {
            if (current[key] === src) return current;
            const next = { ...current };
            if (src) next[key] = src;
            else delete next[key];
            return next;
        });
    }, []);

    const onDimensionsChange = useCallback((key: string, size?: { width: number; height: number }) => {
        setDimensions(current => {
            const prev = current[key];
            if (!size && !prev) return current;
            if (size && prev && prev.width === size.width && prev.height === size.height) return current;
            const next = { ...current };
            if (size) next[key] = size;
            else delete next[key];
            return next;
        });
    }, []);

    const multi = entries.length > 1;
    const rowHeight = useMemo(() => {
        if (!multi) return undefined;
        const ratios = entries.map(({ item, image }, index) => {
            const size = dimensions[JSON.stringify([item.runId, item.id, image.id, index])] ?? image.dimensions;
            return size && size.height > 0 ? size.width / size.height : 1;
        });
        return fitSharedRowHeight(ratios, availableWidth);
    }, [multi, entries, dimensions, availableWidth]);

    const gallery = useMemo<LightboxImage[]>(
        () =>
            entries.flatMap(({ item, image, label }, index) => {
                const src = sources[JSON.stringify([item.runId, item.id, image.id, index])];
                if (!src) return [];
                return [
                    {
                        src,
                        alt: label ?? m.desktop_action_screenshot({ number: index + 1 }),
                        ...(image.original && {
                            verify: {
                                check: async (signal: AbortSignal) => {
                                    await transport.getToolImage(item.runId, item.id, image.id, signal);
                                },
                                error: m.desktop_image_unavailable({ number: index + 1 }),
                            },
                        }),
                    },
                ];
            }),
        [entries, sources, transport]
    );

    if (entries.length === 0) return null;

    const style = {
        ...(rowHeight !== undefined && { '--preview-max-height': `${rowHeight}px` }),
        ...(availableWidth > 0 && { '--preview-max-width': `${Math.min(availableWidth, SHARED_IMAGE_MAX_WIDTH)}px` }),
    } as CSSProperties;

    return (
        <div className={styles.wrapper}>
            <Scrollable
                horizontal
                vertical={false}
                scrollbar={false}
                edgeFade
                className={styles.scroll}
                containerClass={styles.viewport}
                containerRef={containerRef}
                contentClass={styles.row}
                data-shared-images=""
                data-count={entries.length}
                data-multi={multi ? '' : undefined}
                style={style}
            >
                {entries.map(({ item, image, label }, index) => (
                    <ToolImage
                        key={item.id}
                        image={image}
                        item={item}
                        index={index}
                        preview={label ?? m.desktop_action_screenshot({ number: index + 1 })}
                        gallery={gallery.length > 1 ? gallery : undefined}
                        onSourceChange={onSourceChange}
                        onDimensionsChange={onDimensionsChange}
                    />
                ))}
            </Scrollable>
        </div>
    );
}
