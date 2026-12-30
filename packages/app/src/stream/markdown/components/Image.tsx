import { Image } from '@clowdy/components/Image';
import { Lightbox, type LightboxOpen } from '@clowdy/components/Lightbox';
import { Pressable } from '@clowdy/components/Pressable';
import * as m from '@clowdy/i18n/messages';
import { use, useEffect, useState } from 'react';

import { useRevokeBlobUrl } from '../../blobUrlRetention';
import { requestPreview } from '../../previewRequests';
import { StreamLinksContext } from '../../StreamLinks';
import { sanitizeStreamdownProps } from '../sanitizeStreamdownProps';

import type { HTMLAttributes, ImgHTMLAttributes } from 'react';
import type { ExtraProps } from 'streamdown';

type ImageProps = ImgHTMLAttributes<HTMLImageElement> & { 'data-image-path'?: string };
type SpanProps = HTMLAttributes<HTMLSpanElement> & {
    'data-image-path'?: string;
    'data-image-alt'?: string;
    'data-image-width'?: string;
    'data-image-height'?: string;
};

const ALLOWED_IMAGE_MIME = /^image\/(?:png|jpeg|gif|webp|svg\+xml)$/i;

function basenameOf(path: string): string {
    return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function LocalStreamdownImage({
    path,
    alt,
    rest,
}: {
    path: string;
    alt: string;
    rest: ImgHTMLAttributes<HTMLImageElement>;
}) {
    const { imagePathBlob } = use(StreamLinksContext);
    const revokeBlobUrl = useRevokeBlobUrl();
    const [state, setState] = useState<{ path: string; url?: string; failed?: boolean }>();

    useEffect(() => {
        if (!imagePathBlob) return;
        let disposed = false;
        let url: string | undefined;
        const request = requestPreview(imagePathBlob, `md-image:${path}`, signal => imagePathBlob(path, signal));

        void request.promise.then(
            blob => {
                if (disposed) return;
                if (!blob.size || (blob.type && !ALLOWED_IMAGE_MIME.test(blob.type))) {
                    setState({ path, failed: true });
                    return;
                }
                url = URL.createObjectURL(blob);
                setState({ path, url });
            },
            () => {
                if (!disposed) setState({ path, failed: true });
            }
        );

        return () => {
            disposed = true;
            request.cancel();
            if (url) revokeBlobUrl(url);
        };
    }, [imagePathBlob, path, revokeBlobUrl]);

    const current = state?.path === path ? state : undefined;
    const label = alt || basenameOf(path) || m.desktop_conversation_image();

    if (!imagePathBlob || current?.failed) {
        return <span data-streamdown="image-fallback">{label}</span>;
    }

    if (!current?.url) {
        return <span data-streamdown="image-wrapper" data-image-path={path} />;
    }

    return (
        <Lightbox src={current.url} alt={label}>
            {(open: LightboxOpen) => (
                <Pressable
                    data-streamdown="image-wrapper"
                    aria-label={alt || m.desktop_conversation_view_image()}
                    onPress={open}
                >
                    <Image
                        data-streamdown="image"
                        src={current.url}
                        alt={alt}
                        onError={() => setState({ path, failed: true })}
                        {...rest}
                    />
                </Pressable>
            )}
        </Lightbox>
    );
}

export function StreamdownImage(props: ExtraProps) {
    const domProps = sanitizeStreamdownProps(props) as ImageProps;
    const { src, alt, 'data-image-path': localPath, ...rest } = domProps;
    const imageSrc = typeof src === 'string' ? src : undefined;
    const imageAlt = typeof alt === 'string' ? alt : '';

    const { machineContentUnavailable } = use(StreamLinksContext);
    if (machineContentUnavailable) return <span>{imageAlt || m.desktop_conversation_image()}</span>;

    if (typeof localPath === 'string' && localPath) {
        return <LocalStreamdownImage path={localPath} alt={imageAlt} rest={rest} />;
    }

    if (!imageSrc) {
        return (
            <span data-streamdown="image-wrapper">
                <img data-streamdown="image" {...rest} alt={imageAlt} />
            </span>
        );
    }

    return (
        <Lightbox src={imageSrc} alt={imageAlt || m.desktop_conversation_image()}>
            {(open: LightboxOpen) => (
                <Pressable
                    data-streamdown="image-wrapper"
                    aria-label={imageAlt || m.desktop_conversation_view_image()}
                    onPress={open}
                >
                    <Image data-streamdown="image" src={imageSrc} alt={imageAlt} {...rest} />
                </Pressable>
            )}
        </Lightbox>
    );
}

/** Renders local Markdown images rewritten to `<span data-image-path>` before rehype-harden runs. */
export function StreamdownSpan(props: ExtraProps) {
    const domProps = sanitizeStreamdownProps(props) as SpanProps;
    const {
        'data-image-path': localPath,
        'data-image-alt': imageAlt,
        'data-image-width': width,
        'data-image-height': height,
        ...rest
    } = domProps;

    if (typeof localPath === 'string' && localPath) {
        return (
            <StreamdownImage
                {...({
                    'data-image-path': localPath,
                    alt: imageAlt ?? '',
                    ...(width && { width }),
                    ...(height && { height }),
                } as ExtraProps)}
            />
        );
    }

    return <span {...rest} />;
}
