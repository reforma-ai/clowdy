import * as m from '@clowdy/i18n/messages';
import { ArrowDown, Gallery } from '@clowdy/icons/14';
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
import { Menu, MenuItem } from '../List';
import { Dialog } from '../Modal';
import { useModalContext } from '../Modal/hooks/useModalProvider';
import { Popover, PopoverScroll, useContextMenu } from '../Popover';
import { Show } from '../Show';
import { Spinner } from '../Spinner';
import { Text } from '../Text';
import styles from './Lightbox.module.css';
import { imageBounds, type LightboxZoom, usePinchZoom } from './usePinchZoom';
import { usePullToClose } from './usePullToClose';

import type { MouseEvent } from 'react';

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
    /** Checks whether a cached image can still be opened when it becomes the active slide. */
    verify?: { check: (signal: AbortSignal) => Promise<void>; error: string };
    /** Downloads this image from its context menu (right-click or long-press). */
    onDownload?: () => void;
};

export type LightboxOpenPayload = LightboxImage & {
    gallery?: readonly LightboxImage[];
    onImageDownload?: (image: LightboxImage) => void;
};

const LightboxHostContext = createContext<((payload: LightboxOpenPayload) => void) | null>(null);

export type LightboxProps = Omit<LightboxImage, 'onDownload'> & {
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
    /** Downloads the active image from its context menu (right-click or long-press). */
    onDownload?: (image: LightboxImage) => void;
    /** Build the trigger; call `open` from `onPress` (e.g. {@link Attachment}, {@link Pressable}). */
    children?: (open: LightboxOpen) => ReactNode;
};

const imageKey = (image: Pick<LightboxImage, 'id' | 'src'>) => image.id ?? image.src ?? '';

/** Left and up go back, right and down go forward. */
const STEP_BY_KEY: Record<string, -1 | 1> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };

/**
 * Taller than this (height over width) and an image fitted to the screen is an unreadable strip, so it fits the width and scrolls: a capture of a whole page.
 * No screen of a device is this tall, so a capture of one is shown whole.
 */
const LONG_IMAGE_RATIO = 3;
const SCROLL_STEP = 80;

/**
 * Image preview over a frosted backdrop via Clowdy modal overlay (`Dialog` + `reactHost`, portaled to `body`).
 * With a `gallery` it lists thumbnails beside the image and steps between images by click and arrow keys.
 * An image is shown whole, except a very tall one, which fits the width and scrolls with the overlay. A click shows one that is
 * scaled down at its own size, and the next click fits it again. While there is somewhere to scroll, up and down scroll instead of stepping.
 * On a phone it is a full-height bottom drawer, where the image scrolls under the title. Pinching resizes the image, and a pull down closes it at its fitted size.
 */
export const Lightbox = observer(function Lightbox({
    id,
    src,
    thumbSrc,
    alt,
    label,
    description,
    error,
    verify,
    gallery,
    isOpen: isOpenProp,
    onOpenChange,
    onSelect,
    onDownload,
    children,
}: LightboxProps) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    // The image stepped to, kept only for the image it was opened from.
    const [stepped, setStepped] = useState<{ from: string; key: string }>();
    const viewerRef = useRef<HTMLDivElement>(null);
    const contextMenu = useContextMenu();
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
            hostOpen({
                id,
                src,
                thumbSrc,
                alt,
                label,
                description,
                error,
                verify,
                gallery,
                onImageDownload: onDownload,
            });
            return;
        }

        setOpen(true);
    }, [isHosted, hostOpen, id, src, thumbSrc, alt, label, description, error, verify, gallery, onDownload, setOpen]);

    const openKey = imageKey({ id, src });
    const fallbackImage: LightboxImage = { id, src, thumbSrc, alt, label, description, error, verify };
    const images = gallery?.some(image => imageKey(image) === openKey) ? gallery : [fallbackImage];
    const selected =
        stepped?.from === openKey && images.some(image => imageKey(image) === stepped.key) ? stepped.key : openKey;
    const index = images.findIndex(image => imageKey(image) === selected);
    const current = images[index] ?? fallbackImage;
    const currentKey = imageKey(current);
    const downloadCurrent = current.onDownload
        ? current.onDownload
        : onDownload
          ? () => onDownload(current)
          : undefined;
    const show = useCallback((next: string) => setStepped({ from: openKey, key: next }), [openKey]);

    useEffect(() => {
        contextMenu.close();
    }, [isOpen, currentKey, contextMenu.close]);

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
            scrollerOf(viewerRef.current)?.scrollTo({ top: 0, left: 0 });
        }
    }, [isOpen, currentKey]);

    useEffect(() => {
        if (!isOpen || contextMenu.isOpen) {
            return;
        }

        const onKeyDown = (event: KeyboardEvent) => {
            const by = STEP_BY_KEY[event.key];

            if (!by || event.defaultPrevented || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
                return;
            }

            const isVertical = event.key === 'ArrowUp' || event.key === 'ArrowDown';
            const scroller = scrollerOf(viewerRef.current);
            const scrolls =
                !!scroller &&
                (isVertical
                    ? scroller.scrollHeight > scroller.clientHeight
                    : images.length < 2 && scroller.scrollWidth > scroller.clientWidth);

            if (!scrolls && images.length < 2) {
                return;
            }

            // Capture phase and stopped: a carousel behind the viewer must not also move.
            event.preventDefault();
            event.stopPropagation();

            if (scrolls) {
                scroller.scrollBy({ [isVertical ? 'top' : 'left']: by * SCROLL_STEP });
            } else {
                // Past either end it wraps.
                show(imageKey(images[(index + by + images.length) % images.length]!));
            }
        };

        document.addEventListener('keydown', onKeyDown, true);

        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen, contextMenu.isOpen, index, images, show]);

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
                        <div className={styles.scroller} data-slot="lightbox-scroller">
                            {current.verify ? (
                                <VerifiedLightboxStage
                                    key={currentKey}
                                    image={current}
                                    active={isOpen}
                                    onContextMenu={downloadCurrent ? contextMenu.areaProps.onContextMenu : undefined}
                                />
                            ) : (
                                <LightboxStage
                                    key={currentKey}
                                    src={current.src}
                                    alt={current.alt}
                                    error={current.error}
                                    onContextMenu={downloadCurrent ? contextMenu.areaProps.onContextMenu : undefined}
                                />
                            )}
                        </div>
                        <Box className={styles.caption} gap="xxs">
                            <Text variant="md" weight="500" truncate className={styles.title}>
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
            <Show when={contextMenu.isOpen && downloadCurrent}>
                <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                    <PopoverScroll>
                        <Menu
                            aria-label={m.common_file_actions()}
                            size="sm"
                            onAction={key => {
                                contextMenu.close();
                                if (key === 'download') downloadCurrent?.();
                            }}
                        >
                            <MenuItem
                                id="download"
                                icon={<ArrowDown aria-hidden="true" />}
                                textValue={m.common_download()}
                            >
                                {m.common_download()}
                            </MenuItem>
                        </Menu>
                    </PopoverScroll>
                </Popover>
            </Show>
        </>
    );
});

Lightbox.displayName = 'Lightbox';

function VerifiedLightboxStage({
    image,
    active,
    onContextMenu,
}: {
    image: LightboxImage;
    active: boolean;
    onContextMenu?: (event: MouseEvent) => void;
}) {
    const verify = image.verify;
    const [result, setResult] = useState<{ verify: typeof verify; valid: boolean }>();

    useEffect(() => {
        setResult(undefined);
        if (!active || !verify) return;

        const controller = new AbortController();
        const settle = (valid: boolean) => {
            if (!controller.signal.aborted) setResult({ verify, valid });
        };
        void verify.check(controller.signal).then(
            () => settle(true),
            () => settle(false)
        );
        return () => controller.abort();
    }, [active, verify]);

    const valid = result?.verify === verify ? result?.valid : undefined;
    return (
        <LightboxStage
            alt={image.alt}
            src={valid ? image.src : undefined}
            error={valid === false ? verify?.error : image.error}
            onContextMenu={onContextMenu}
        />
    );
}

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
    onDownload,
}: {
    children: ReactNode;
    onOpenImagesChange?: (srcs: readonly string[]) => void;
    onDownload?: (image: LightboxImage) => void;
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
                verify={active?.verify}
                gallery={active?.gallery}
                onDownload={active?.onImageDownload ?? onDownload}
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

/** What scrolls when the image is larger than its room: the overlay, or the place of the image in a drawer. */
function scrollerOf(element: HTMLElement | null): HTMLElement | null {
    const overlay = element?.closest<HTMLElement>('[data-modal-overlay]') ?? null;

    return overlay?.hasAttribute('data-modal-drawer')
        ? overlay.querySelector<HTMLElement>('[data-slot="lightbox-scroller"]')
        : overlay;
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
    onContextMenu,
}: {
    src?: string;
    alt: string;
    error?: string;
    onContextMenu?: (event: MouseEvent) => void;
}) {
    const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
    const [isSmall, setIsSmall] = useState(false);
    const [isLong, setIsLong] = useState(false);
    const [canZoom, setCanZoom] = useState(false);
    const [zoom, setZoom] = useState<LightboxZoom | null>(null);
    const isZoomed = zoom !== null && zoom.width !== 'fit';
    const imageRef = useRef<HTMLImageElement>(null);
    const fittedWidth = useRef(0);
    const settle = useCallback((image: HTMLImageElement) => {
        setIsSmall(image.naturalWidth < 320 && image.naturalHeight < 320);
        setIsLong(image.naturalHeight > image.naturalWidth * LONG_IMAGE_RATIO);
        setStatus('loaded');
    }, []);
    const settleCached = useCallback(
        (image: HTMLImageElement | null) => {
            imageRef.current = image;

            if (image?.complete && image.naturalWidth > 0) {
                settle(image);
            }
        },
        [settle]
    );

    // Only an image that is scaled down has another size to show. The window can change its size while it is open.
    useLayoutEffect(() => {
        const image = imageRef.current;

        if (!image || status !== 'loaded' || isZoomed) {
            return;
        }

        const measure = () => {
            fittedWidth.current = imageBounds(image).width;
            setCanZoom(!isSmall && image.naturalWidth > image.clientWidth + 1);
        };

        measure();

        const observer = new ResizeObserver(measure);

        observer.observe(image);

        return () => observer.disconnect();
    }, [status, isSmall, isZoomed]);

    usePinchZoom(imageRef, fittedWidth, status === 'loaded' && !error && !!src, setZoom);

    // Once the image has its new size, keep its anchored point under the pointer or the fingers.
    useLayoutEffect(() => {
        const image = imageRef.current;

        if (!zoom || !image) {
            return;
        }

        const { anchor } = zoom;
        const { left, top, width, height } = imageBounds(image);

        scrollerOf(image)?.scrollBy({
            left: left + anchor.x * width - anchor.clientX,
            top: top + anchor.y * height - anchor.clientY,
        });
    }, [zoom]);

    const canToggleZoom = canZoom || isZoomed;

    const toggleZoom = (event: MouseEvent) => {
        const image = imageRef.current;

        if (!canToggleZoom || !image) {
            return;
        }

        const { left, top, width, height } = imageBounds(image);
        // A press from the keyboard has no point: the middle of the image is it.
        const clientX = event.detail === 0 ? left + width / 2 : event.clientX;
        const clientY = event.detail === 0 ? top + height / 2 : event.clientY;

        setZoom({
            width: isZoomed ? 'fit' : 'actual',
            anchor: { x: (clientX - left) / width, y: (clientY - top) / height, clientX, clientY },
        });
    };

    const effectiveStatus = error ? 'error' : !src ? 'loading' : status;

    return (
        <Box
            direction="row"
            className={styles.stage}
            align="center"
            justify="center"
            data-status={effectiveStatus}
            data-small-image={(isSmall && !isZoomed) || undefined}
            data-long={isLong || undefined}
            data-zoomed={isZoomed || undefined}
        >
            {src && !error && (
                // Not `disabled` when there is nothing to zoom: the pull down that closes starts on it.
                <button
                    type="button"
                    className={styles.zoom}
                    data-slot="lightbox-zoom"
                    tabIndex={canToggleZoom ? undefined : -1}
                    aria-disabled={!canToggleZoom || undefined}
                    aria-description={canToggleZoom ? (isZoomed ? m.common_zoom_out() : m.common_zoom_in()) : undefined}
                    onClick={toggleZoom}
                    onContextMenu={onContextMenu}
                >
                    <img
                        draggable={false}
                        ref={settleCached}
                        className={styles.image}
                        style={typeof zoom?.width === 'number' ? { width: zoom.width } : undefined}
                        src={src}
                        alt={alt}
                        onLoad={event => settle(event.currentTarget)}
                        onError={() => setStatus('error')}
                    />
                </button>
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
