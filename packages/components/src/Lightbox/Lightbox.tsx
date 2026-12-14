import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { createContext, type ReactNode, use, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { Box } from '../Box';
import { For } from '../For';
import { Image } from '../Image';
import { Dialog } from '../Modal';
import { Show } from '../Show';
import { Spinner } from '../Spinner';
import { Text } from '../Text';
import styles from './Lightbox.module.css';

export type LightboxOpen = () => void;

export type LightboxImage = {
    src: string;
    alt: string;
    /** Modal title when it differs from `alt`. */
    label?: string;
    /** Text under the image. */
    description?: string;
};

export type LightboxOpenPayload = LightboxImage & {
    gallery?: readonly LightboxImage[];
};

const LightboxHostContext = createContext<((payload: LightboxOpenPayload) => void) | null>(null);

export type LightboxProps = LightboxImage & {
    /**
     * Images the viewer can step through, in order. The one whose `src` matches opens first.
     * Omit it, or leave `src` out of it, to show a single image.
     */
    gallery?: readonly LightboxImage[];
    /** Controlled visibility. Omit to let the trigger call `open`. */
    isOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** Build the trigger; call `open` from `onPress` (e.g. {@link Attachment}, {@link Pressable}). */
    children?: (open: LightboxOpen) => ReactNode;
};

/** Left and up go back, right and down go forward. */
const STEP_BY_KEY: Record<string, -1 | 1> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };

/** Taller than this (height over width) and an image fills the width and scrolls, so a page preview stays readable. */
const LONG_IMAGE_RATIO = 1.8;
const LONG_IMAGE_SCROLL_STEP = 80;

/**
 * Image preview over a frosted backdrop via Clowdy modal overlay (`Dialog` + `reactHost`, portaled to `body`).
 * With a `gallery` it lists thumbnails beside the image and steps between images by click and arrow keys.
 * A very tall image scrolls with the overlay; up and down then scroll it instead of stepping.
 */
export const Lightbox = observer(function Lightbox({
    src,
    alt,
    label,
    description,
    gallery,
    isOpen: isOpenProp,
    onOpenChange,
    children,
}: LightboxProps) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    // The image stepped to, kept only for the `src` it was opened from.
    const [stepped, setStepped] = useState<{ from: string; src: string }>();
    const viewerRef = useRef<HTMLDivElement>(null);
    const hostOpen = use(LightboxHostContext);
    const isHosted = isOpenProp === undefined && hostOpen !== null;
    const isOpen = isHosted ? false : (isOpenProp ?? uncontrolledOpen);
    const setOpen = useCallback(
        (next: boolean) => {
            onOpenChange?.(next);

            if (!next) {
                setStepped(undefined);
            }

            if (isOpenProp === undefined) {
                setUncontrolledOpen(next);
            }
        },
        [isOpenProp, onOpenChange]
    );
    const open = useCallback(() => {
        if (isHosted) {
            hostOpen({ src, alt, label, description, gallery });
            return;
        }

        setOpen(true);
    }, [isHosted, hostOpen, src, alt, label, description, gallery, setOpen]);

    const images = gallery?.some(image => image.src === src) ? gallery : [{ src, alt, label, description }];
    const selected = stepped?.from === src && images.some(image => image.src === stepped.src) ? stepped.src : src;
    const index = images.findIndex(image => image.src === selected);
    const current = images[index] ?? { src, alt, label, description };
    const show = useCallback((next: string) => setStepped({ from: src, src: next }), [src]);

    useLayoutEffect(() => {
        if (isOpen) {
            const overlay = viewerRef.current?.closest<HTMLElement>('[data-modal-overlay]');

            if (overlay) {
                overlay.scrollTop = 0;
            }
        }
    }, [isOpen, current.src]);

    useEffect(() => {
        if (!isOpen) {
            return;
        }

        const onKeyDown = (event: KeyboardEvent) => {
            const by = STEP_BY_KEY[event.key];

            if (!by || event.defaultPrevented || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
                return;
            }

            const scroller = event.key === 'ArrowUp' || event.key === 'ArrowDown' ? longImage(viewerRef.current) : null;

            if (!scroller && images.length < 2) {
                return;
            }

            // Capture phase and stopped: a carousel behind the viewer must not also move.
            event.preventDefault();
            event.stopPropagation();

            if (scroller) {
                scroller.scrollBy({ top: by * LONG_IMAGE_SCROLL_STEP });
            } else {
                // Past either end it wraps.
                show(images[(index + by + images.length) % images.length]!.src);
            }
        };

        document.addEventListener('keydown', onKeyDown, true);

        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen, index, images, show]);

    if (isHosted) {
        return <>{children?.(open)}</>;
    }

    return (
        <>
            {children?.(open)}
            <Dialog
                name="lightbox"
                isOpen={isOpen}
                onOpenChange={setOpen}
                type="overlay"
                scrollable="overlay"
                class={styles.window}
                overlayClass={styles.overlay}
                height="auto"
                shadow
                clickOut
                closeButton
                ariaLabel={current.label ?? current.alt}
            >
                <div ref={viewerRef} className={styles.viewer}>
                    <Show when={images.length > 1}>
                        <Box className={styles.thumbs} role="group" aria-label={m.common_images()}>
                            <For each={images}>
                                {(image, position) => (
                                    <button
                                        key={position}
                                        ref={element => {
                                            if (position === index) {
                                                element?.scrollIntoView?.({ block: 'nearest' });
                                            }
                                        }}
                                        type="button"
                                        className={styles.thumb}
                                        data-slot="lightbox-thumb"
                                        aria-label={image.label ?? image.alt}
                                        aria-current={position === index || undefined}
                                        onClick={() => show(image.src)}
                                    >
                                        <Image className={styles.thumbImage} src={image.src} alt="" loading="lazy" />
                                    </button>
                                )}
                            </For>
                        </Box>
                    </Show>
                    <div className={styles.picture} data-described={current.description ? '' : undefined}>
                        <LightboxStage key={current.src} src={current.src} alt={current.alt} />
                        <Box className={styles.caption} gap="xxs">
                            <Text variant="md" weight="500" truncate>
                                {current.label ?? current.alt}
                            </Text>
                            <Show when={current.description}>
                                {text => (
                                    <Text variant="sm" color="secondary" wrap="anywhere" className={styles.description}>
                                        {text}
                                    </Text>
                                )}
                            </Show>
                        </Box>
                    </div>
                </div>
            </Dialog>
        </>
    );
});

Lightbox.displayName = 'Lightbox';

/**
 * Shared overlay host for uncontrolled {@link Lightbox} triggers inside volatile lists (such as a live message stream),
 * so regrouping or folding a trigger row never closes an open preview.
 */
export function LightboxHost({
    children,
    onOpenImagesChange,
}: {
    children: ReactNode;
    onOpenImagesChange?: (srcs: readonly string[]) => void;
}) {
    const [active, setActive] = useState<LightboxOpenPayload | null>(null);
    const open = useCallback((payload: LightboxOpenPayload) => {
        setActive(payload);
    }, []);

    useEffect(() => {
        if (!onOpenImagesChange) {
            return;
        }

        if (!active) {
            onOpenImagesChange([]);
            return;
        }

        const srcs = new Set<string>([active.src]);

        for (const item of active.gallery ?? []) {
            srcs.add(item.src);
        }

        onOpenImagesChange([...srcs]);
    }, [active, onOpenImagesChange]);

    return (
        <LightboxHostContext value={open}>
            {children}
            <Lightbox
                src={active?.src ?? ''}
                alt={active?.alt ?? ''}
                label={active?.label}
                description={active?.description}
                gallery={active?.gallery}
                isOpen={active !== null}
                onOpenChange={next => {
                    if (!next) {
                        setActive(null);
                    }
                }}
            />
        </LightboxHostContext>
    );
}

/** The overlay scrolls vertically when the selected image is long. */
function longImage(viewer: HTMLElement | null): HTMLElement | null {
    return viewer?.querySelector('[data-long]') ? viewer.closest<HTMLElement>('[data-modal-overlay]') : null;
}

/**
 * Checkerboard stage for one image. Mounted per open and per `src`, so each starts loading.
 * An image already complete when it mounts (cached) settles at once: React's replayed `load`
 * misses it in some browsers.
 */
const LightboxStage = observer(function LightboxStage({ src, alt }: { src: string; alt: string }) {
    const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
    const [isSmall, setIsSmall] = useState(false);
    const [isLong, setIsLong] = useState(false);
    const settle = useCallback((image: HTMLImageElement) => {
        setIsSmall(image.naturalWidth < 320 && image.naturalHeight < 320);
        setIsLong(image.naturalHeight > image.naturalWidth * LONG_IMAGE_RATIO);
        setStatus('loaded');
    }, []);
    const settleCached = useCallback(
        (image: HTMLImageElement | null) => {
            if (image?.complete && image.naturalWidth > 0) {
                settle(image);
            }
        },
        [settle]
    );

    return (
        <Box
            direction="row"
            className={styles.stage}
            align="center"
            justify="center"
            data-status={status}
            data-small-image={isSmall || undefined}
            data-long={isLong || undefined}
        >
            <img
                draggable={false}
                ref={settleCached}
                className={styles.image}
                src={src}
                alt={alt}
                onLoad={event => settle(event.currentTarget)}
                onError={() => setStatus('error')}
            />
            <Show when={status === 'loading'}>
                <Spinner size="lg" className={styles.status} />
            </Show>
            <Show when={status === 'error'}>
                <Text role="alert" color="secondary" className={styles.status}>
                    {m.common_couldn_t_load_image()}
                </Text>
            </Show>
        </Box>
    );
});
