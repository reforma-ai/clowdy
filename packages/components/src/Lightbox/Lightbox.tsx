import * as m from '@clowdy/i18n/messages';
import { Gallery } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import {
    createContext,
    type ReactNode,
    type RefObject,
    use,
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { Box } from '../Box';
import { For } from '../For';
import { Image } from '../Image';
import { Dialog } from '../Modal';
import { useModalContext } from '../Modal/hooks/useModalProvider';
import { Show } from '../Show';
import { Spinner } from '../Spinner';
import { Text } from '../Text';
import styles from './Lightbox.module.css';
import { usePullToClose } from './usePullToClose';

export type LightboxOpen = () => void;

export type LightboxImage = {
    /** Stable identity when `src` loads lazily or changes while open. Defaults to `src`. */
    id?: string;
    /** Image URL; omit while loading lazily. */
    src?: string;
    /** Optional thumbnail URL for the gallery strip when different from `src`. */
    thumbSrc?: string;
    alt: string;
    /** Modal title when it differs from `alt`. */
    label?: string;
    /** Text under the image. */
    description?: string;
    /** Error message shown on the stage when lazy loading failed. */
    error?: string;
};

export type LightboxOpenPayload = LightboxImage & {
    gallery?: readonly LightboxImage[];
};

const LightboxHostContext = createContext<((payload: LightboxOpenPayload) => void) | null>(null);

export type LightboxProps = LightboxImage & {
    /**
     * Images the viewer can step through, in order. The one whose `id` (or `src`) matches opens first.
     * Omit it, or leave the opened image out of it, to show a single image.
     */
    gallery?: readonly LightboxImage[];
    /** Controlled visibility. Omit to let the trigger call `open`. */
    isOpen?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** Called when the active gallery image changes while open (including on open), so callers can load it lazily. */
    onSelect?: (image: LightboxImage, index: number) => void;
    /** Build the trigger; call `open` from `onPress` (e.g. {@link Attachment}, {@link Pressable}). */
    children?: (open: LightboxOpen) => ReactNode;
};

const imageKey = (image: Pick<LightboxImage, 'id' | 'src'>) => image.id ?? image.src ?? '';

/** Left and up go back, right and down go forward. */
const STEP_BY_KEY: Record<string, -1 | 1> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };

/** Taller than this (height over width) and an image fills the width and scrolls, so a page preview stays readable. */
const LONG_IMAGE_RATIO = 1.8;
const LONG_IMAGE_SCROLL_STEP = 80;

/**
 * Image preview over a frosted backdrop via Clowdy modal overlay (`Dialog` + `reactHost`, portaled to `body`).
 * With a `gallery` it lists thumbnails beside the image and steps between images by click and arrow keys.
 * A very tall image scrolls with the overlay; up and down then scroll it instead of stepping.
 * On a phone it fills the screen with the image in the middle, and a pull down with a finger closes it.
 */
export const Lightbox = observer(function Lightbox({
    id,
    src,
    thumbSrc,
    alt,
    label,
    description,
    error,
    gallery,
    isOpen: isOpenProp,
    onOpenChange,
    onSelect,
    children,
}: LightboxProps) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    // The image stepped to, kept only for the image it was opened from.
    const [stepped, setStepped] = useState<{ from: string; key: string }>();
    const viewerRef = useRef<HTMLDivElement>(null);
    const onSelectRef = useRef(onSelect);
    onSelectRef.current = onSelect;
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
            hostOpen({ id, src, thumbSrc, alt, label, description, error, gallery });
            return;
        }

        setOpen(true);
    }, [isHosted, hostOpen, id, src, thumbSrc, alt, label, description, error, gallery, setOpen]);

    const openKey = imageKey({ id, src });
    const fallbackImage: LightboxImage = { id, src, thumbSrc, alt, label, description, error };
    const images = gallery?.some(image => imageKey(image) === openKey) ? gallery : [fallbackImage];
    const selected =
        stepped?.from === openKey && images.some(image => imageKey(image) === stepped.key) ? stepped.key : openKey;
    const index = images.findIndex(image => imageKey(image) === selected);
    const current = images[index] ?? fallbackImage;
    const currentKey = imageKey(current);
    const show = useCallback((next: string) => setStepped({ from: openKey, key: next }), [openKey]);

    const currentRef = useRef(current);
    currentRef.current = current;
    const indexRef = useRef(index);
    indexRef.current = index;

    useEffect(() => {
        if (isOpen) {
            onSelectRef.current?.(currentRef.current, Math.max(0, indexRef.current));
        }
    }, [isOpen, currentKey]);

    useLayoutEffect(() => {
        if (isOpen) {
            const overlay = viewerRef.current?.closest<HTMLElement>('[data-modal-overlay]');

            if (overlay) {
                overlay.scrollTop = 0;
            }
        }
    }, [isOpen, currentKey]);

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
                show(imageKey(images[(index + by + images.length) % images.length]!));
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
                compact="window"
                scrollable="overlay"
                class={styles.window}
                overlayClass={styles.overlay}
                height="auto"
                shadow
                clickOut
                closeButton
                ariaLabel={current.label ?? current.alt}
            >
                <LightboxViewer ref={viewerRef}>
                    <Show when={images.length > 1}>
                        <Box className={styles.thumbs} role="group" aria-label={m.common_images()}>
                            <For each={images}>
                                {(image, position) => {
                                    const thumb = image.thumbSrc ?? image.src;
                                    const key = imageKey(image);
                                    return (
                                        <button
                                            key={key || position}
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
                                            onClick={() => show(key)}
                                        >
                                            {thumb ? (
                                                <Image
                                                    className={styles.thumbImage}
                                                    src={thumb}
                                                    alt=""
                                                    loading="lazy"
                                                />
                                            ) : (
                                                <span className={styles.thumbPlaceholder} aria-hidden>
                                                    <Gallery />
                                                </span>
                                            )}
                                        </button>
                                    );
                                }}
                            </For>
                        </Box>
                    </Show>
                    <div className={styles.picture} data-described={current.description ? '' : undefined}>
                        <LightboxStage key={currentKey} src={current.src} alt={current.alt} error={current.error} />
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
                </LightboxViewer>
            </Dialog>
        </>
    );
});

Lightbox.displayName = 'Lightbox';

/** What the modal holds: it is inside it, so it can close it. */
function LightboxViewer({ ref, children }: { ref: RefObject<HTMLDivElement | null>; children: ReactNode }) {
    const { modal } = useModalContext();

    usePullToClose(ref, () => modal.cancel());

    return (
        <div ref={ref} className={styles.viewer}>
            {children}
        </div>
    );
}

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

        const srcs = new Set<string>();

        if (active.src) {
            srcs.add(active.src);
        }

        for (const item of active.gallery ?? []) {
            if (item.src) {
                srcs.add(item.src);
            }
        }

        onOpenImagesChange([...srcs]);
    }, [active, onOpenImagesChange]);

    return (
        <LightboxHostContext value={open}>
            {children}
            <Lightbox
                id={active?.id}
                src={active?.src}
                thumbSrc={active?.thumbSrc}
                alt={active?.alt ?? ''}
                label={active?.label}
                description={active?.description}
                error={active?.error}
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
 * Checkerboard stage for one image. Mounted per open and per key, so each starts loading.
 * An image already complete when it mounts (cached) settles at once: React's replayed `load`
 * misses it in some browsers.
 */
const LightboxStage = observer(function LightboxStage({
    src,
    alt,
    error,
}: {
    src?: string;
    alt: string;
    error?: string;
}) {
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

    const effectiveStatus = error ? 'error' : !src ? 'loading' : status;

    return (
        <Box
            direction="row"
            className={styles.stage}
            align="center"
            justify="center"
            data-status={effectiveStatus}
            data-small-image={isSmall || undefined}
            data-long={isLong || undefined}
        >
            {src && !error && (
                <img
                    draggable={false}
                    ref={settleCached}
                    className={styles.image}
                    src={src}
                    alt={alt}
                    onLoad={event => settle(event.currentTarget)}
                    onError={() => setStatus('error')}
                />
            )}
            <Show when={effectiveStatus === 'loading'}>
                <Spinner size="lg" className={styles.status} />
            </Show>
            <Show when={effectiveStatus === 'error'}>
                <Text role="alert" color="secondary" className={styles.status}>
                    {error || m.common_couldn_t_load_image()}
                </Text>
            </Show>
        </Box>
    );
});
