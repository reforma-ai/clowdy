import { useLayoutEffect } from 'react';

import type { RefObject } from 'react';

/** How long the width has to hold still before the blocks are contained again: a drag of a divider changes it on every frame. */
const SETTLE_MS = 150;

/** Room for the focus ring of a link at the edge of its block: containment cuts what a block paints outside its box. */
const FOCUS_RING_ROOM = '6px';

interface BlockState {
    visibility: string;
    intrinsicSize: string;
    clipMargin: string;
    text: string | undefined;
    skipped: boolean;
    onVisibility: EventListener;
}

/** The scrollport the answer is read in. */
function scrollportOf(content: HTMLElement): HTMLElement | undefined {
    let parent = content.parentElement;
    while (parent && !/auto|scroll/.test(getComputedStyle(parent).overflowY)) parent = parent.parentElement;
    return parent ?? undefined;
}

/** Keep offscreen blocks of a growing answer out of layout, without estimating the conversation's scroll height. */
export function useStreamingContainment(ref: RefObject<HTMLElement | null>, streaming: boolean): void {
    useLayoutEffect(() => {
        const content = ref.current;
        if (!streaming || !content) return;
        const blocks = new Map<HTMLElement, BlockState>();
        const dirty = new Set<HTMLElement>();
        let frame = 0;
        /** The width or a font has changed: every measured height is old. */
        let outdated = false;
        let settling: ReturnType<typeof setTimeout> | undefined;
        const widths = new WeakMap<Element, number>();
        let disposed = false;
        const restore = (block: HTMLElement, previous: BlockState) => {
            block.style.contentVisibility = previous.visibility;
            block.style.containIntrinsicBlockSize = previous.intrinsicSize;
            block.style.setProperty('overflow-clip-margin', previous.clipMargin);
        };
        const release = (block: HTMLElement, previous: BlockState) => {
            restore(block, previous);
            resize.unobserve(block);
            widths.delete(block);
            block.removeEventListener('contentvisibilityautostatechange', previous.onVisibility);
            blocks.delete(block);
        };
        /**
         * Gives every block back to normal layout for as long as the width changes: a skipped one keeps the height of the old width. Those above the reader grow or shrink at once
         * then, so the block being read is put back where it was, before the frame is painted.
         */
        const releaseAll = () => {
            const scroll = scrollportOf(content);
            const view = scroll?.getBoundingClientRect();
            const reading =
                view && [...blocks.keys()].find(block => block.getBoundingClientRect().bottom > view.top + 1);
            const top = reading?.getBoundingClientRect().top;
            for (const [block, previous] of [...blocks]) release(block, previous);
            if (scroll && reading && top !== undefined) {
                const moved = reading.getBoundingClientRect().top - top;
                if (moved !== 0) scroll.scrollTop += moved;
            }
        };
        const measure = () => {
            frame = 0;
            if (disposed) return;
            if (outdated) {
                outdated = false;
                if (blocks.size > 0) releaseAll();
                clearTimeout(settling);
                settling = setTimeout(() => {
                    settling = undefined;
                    schedule();
                }, SETTLE_MS);
            }
            if (settling !== undefined) return;
            const current = new Set(
                [...content.querySelectorAll<HTMLElement>('[class~="streamdown:root"] > [data-streamdown]')].flatMap(
                    block => {
                        const kind = block.dataset.streamdown;
                        const safe =
                            kind === 'p' ||
                            kind?.startsWith('heading-') ||
                            kind === 'table-container' ||
                            (kind === 'code-block' && block.querySelector('[data-streamdown="code-block-body"]'));
                        if (!safe || block.querySelector('img, video, canvas, iframe')) return [];
                        // The wrapper already establishes a formatting context; containing the outer table plate would
                        // stop its child's margin collapsing and add space above the table.
                        const target =
                            kind === 'table-container'
                                ? block.querySelector<HTMLElement>('[data-streamdown="table-wrapper"]')
                                : block;
                        return target ? [target] : [];
                    }
                )
            );
            for (const [block, previous] of blocks) {
                if (!current.has(block)) release(block, previous);
            }
            const pending = [...current].filter(
                block => !blocks.has(block) || (dirty.has(block) && blocks.get(block)!.skipped)
            );
            dirty.clear();
            if (!pending.length) return;
            // Read every real box before writing containment. In particular, the fallback is its measured content height,
            // never a guessed paragraph/code height that would move the saved reading position when switching chats.
            for (const block of pending) {
                if (!blocks.has(block)) {
                    const onVisibility: EventListener = event => {
                        const state = blocks.get(block);
                        if (state) state.skipped = (event as Event & { skipped: boolean }).skipped;
                    };
                    blocks.set(block, {
                        visibility: block.style.contentVisibility,
                        intrinsicSize: block.style.containIntrinsicBlockSize,
                        clipMargin: block.style.getPropertyValue('overflow-clip-margin'),
                        text: undefined,
                        skipped: false,
                        onVisibility,
                    });
                    block.addEventListener('contentvisibilityautostatechange', onVisibility);
                }
                const kind = block.dataset.streamdown;
                blocks.get(block)!.text =
                    kind === 'p' || kind?.startsWith('heading-') ? (block.textContent ?? '') : undefined;
                block.style.contentVisibility = 'visible';
            }
            const sizes = pending.map(block => {
                const style = getComputedStyle(block);
                const outer = block.getBoundingClientRect().height;
                const spacing = [
                    style.paddingTop,
                    style.paddingBottom,
                    style.borderTopWidth,
                    style.borderBottomWidth,
                ].reduce((sum, value) => sum + (Number.parseFloat(value) || 0), 0);
                return Math.max(0, outer - spacing);
            });
            pending.forEach((block, index) => {
                block.style.containIntrinsicBlockSize = `${sizes[index]}px`;
                block.style.contentVisibility = 'auto';
                block.style.setProperty('overflow-clip-margin', FOCUS_RING_ROOM);
                resize.observe(block);
            });
        };
        const schedule = (all = false) => {
            outdated ||= all;
            // Scroll chrome's mount measurements finish in microtasks first, so they do not force skipped blocks to render.
            if (!frame) frame = requestAnimationFrame(measure);
        };
        const mutations = new MutationObserver(records => {
            for (const record of records) {
                let target = record.target instanceof HTMLElement ? record.target : record.target.parentElement;
                while (target && target !== content) {
                    const previous = blocks.get(target);
                    if (previous) {
                        // Tooltip/focus helpers may replace spans without changing the paragraph's text or geometry.
                        if (previous.text === undefined || previous.text !== target.textContent) dirty.add(target);
                        break;
                    }
                    target = target.parentElement;
                }
            }
            schedule();
        });
        mutations.observe(content, { childList: true, characterData: true, subtree: true });
        const resize = new ResizeObserver(entries => {
            for (const entry of entries) {
                const next = entry.contentRect.width;
                // Skipped content can report a zero box. It is not a real resize and must not unskip the whole answer.
                if (next <= 0) continue;
                const block = entry.target as HTMLElement;
                if (blocks.has(block) && entry.contentRect.height > 0 && block.style.contentVisibility === 'auto') {
                    // Keep wrapping/expansion changes while visible as the next exact offscreen fallback.
                    block.style.containIntrinsicBlockSize = `${entry.contentRect.height}px`;
                }
                const previous = widths.get(entry.target);
                // Rounding wraps no line another way.
                if (previous !== undefined && Math.abs(next - previous) < 0.5) continue;
                widths.set(entry.target, next);
                // A table can break out beyond the reading column, so watch its width as well as the column's.
                if (previous !== undefined) schedule(true);
            }
        });
        resize.observe(content);
        const refresh = () => schedule(true);
        document.fonts?.addEventListener('loadingdone', refresh);
        void document.fonts?.ready.then(() => {
            if (!disposed) schedule(true);
        });
        schedule();
        return () => {
            disposed = true;
            cancelAnimationFrame(frame);
            clearTimeout(settling);
            document.fonts?.removeEventListener('loadingdone', refresh);
            mutations.disconnect();
            resize.disconnect();
            for (const [block, previous] of blocks) {
                block.removeEventListener('contentvisibilityautostatechange', previous.onVisibility);
                restore(block, previous);
            }
        };
    }, [ref, streaming]);
}
