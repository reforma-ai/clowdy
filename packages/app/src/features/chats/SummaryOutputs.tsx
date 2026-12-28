import { Collapsible } from '@clowdy/components/Collapsible';
import { Lightbox, type LightboxImage } from '@clowdy/components/Lightbox';
import { GridListItem, listBoxItemDataShow, RowActionButton, RowControls } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Close, Gallery } from '@clowdy/icons/14';
import { folderNames, parsePullRequestUrl } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useRootStore } from '../../stores';
import { requestPreview } from '../../stream/previewRequests';
import { chatFolder } from '../agents/agentTree';
import { resolveBackendFolderId } from '../backends/spaceSync';
import { useChatPullRequests } from '../changes/chatPullRequests';
import { chatPlace, isPlaceReady } from '../sidePanel/currentPlace';
import { usePullRequestTitles } from '../tasks/pullRequestTitles';
import { referenceView } from '../tasks/referenceView';
import { openReference } from '../tasks/taskNav';
import { isFolderReference, isUrlReference, referenceKey, relativeOf } from '../tasks/taskReferences';
import { ComposerBannerList } from './ComposerBanner';
import { infoPanelPreferences } from './infoPanelPreferences';
import styles from './SummaryOutputs.module.css';
import { SummaryGroup } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { useChatOutputs } from './useChatOutputs';

import type {
    BackendFolder,
    Chat,
    ChatImageOutput,
    ChatOutput,
    ProjectFolder,
    Task,
    TaskReference,
    ToolImageMime,
} from '@clowdy/protocol';

const MAX_TOOL_IMAGE_BYTES = 4 * 1024 * 1024;

const IMAGE_FILE_MIME: Readonly<Record<string, ToolImageMime>> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
};

const ALLOWED_TOOL_MIMES = new Set<string>(Object.values(IMAGE_FILE_MIME));

/** The MIME type of an ordinary file path that opens in the image preview, or `undefined` for other files. */
export function imageMimeOfPath(path: string): ToolImageMime | undefined {
    const extension = path.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    return extension ? IMAGE_FILE_MIME[extension] : undefined;
}

const imageRowKey = (id: string) => `image:${id}`;

interface OutputEntry {
    key: string;
    reference: TaskReference;
    /** Where it came from when not from the chat itself: the title of a thread or the key of a task. */
    origin?: string;
    /** The chat's own entry, which can be taken off here. One of a task is taken off on the task. */
    own?: ChatOutput;
}

interface GallerySource {
    key: string;
    label: string;
    alt: string;
    description?: string;
    load: (signal: AbortSignal) => Promise<Blob>;
    previewKey: string;
}

/**
 * The chat's outputs, then those of its tasks. One that both have is listed once, as the chat's. A task's pull request that Source control shows for the chat is left to it (`isListed`, by
 * address).
 */
export function chatOutputEntries(
    outputs: readonly ChatOutput[],
    tasks: readonly Pick<Task, 'key' | 'references'>[],
    isListed: (pullRequestUrl: string) => boolean,
    titleOf: (chatId: string) => string | undefined = () => undefined
): OutputEntry[] {
    const entries = new Map<string, OutputEntry>();

    for (const own of outputs) {
        const key = referenceKey(own.output);
        const origin = own.sourceChatId && (titleOf(own.sourceChatId) ?? own.sourceTitle);

        entries.set(key, { key, reference: own.output, origin, own });
    }

    for (const task of tasks) {
        for (const reference of task.references ?? []) {
            const key = referenceKey(reference);
            const request = reference.kind === 'url' ? parsePullRequestUrl(reference.url)?.url : undefined;

            if (!entries.has(key) && !(request && isListed(request)))
                entries.set(key, { key, reference, origin: task.key });
        }
    }

    return [...entries.values()];
}

/** The files of a backend's tasks name the folders of the backend. This gives them the folder of this device that is the same one, so they open here; one without such a folder stays as it is. */
export function withLocalFolders<T extends Pick<Task, 'references'>>(
    tasks: readonly T[],
    backendFolders: readonly BackendFolder[],
    folders: readonly ProjectFolder[]
): T[] {
    const localIds = new Map(
        folders.map(folder => [resolveBackendFolderId(backendFolders, folders, folder.id), folder.id] as const)
    );

    return tasks.map(task => ({
        ...task,
        references: task.references?.map(reference =>
            isUrlReference(reference)
                ? reference
                : { ...reference, folderId: localIds.get(reference.folderId) ?? reference.folderId }
        ),
    }));
}

/** The tooltip path for a generated image that also has a saved copy in a folder of the space. */
function savedFilePath(
    file: NonNullable<ChatImageOutput['file']>,
    folders: readonly ProjectFolder[],
    referenceFolders: readonly ProjectFolder[]
): string {
    const isElsewhere =
        !folders.some(folder => folder.id === file.folderId) &&
        referenceFolders.some(folder => folder.id === file.folderId);
    const list = isElsewhere ? referenceFolders : folders;
    const index = list.findIndex(folder => folder.id === file.folderId);
    const place = list.length > 1 && index !== -1 ? `${folderNames(list)[index]}/` : '';
    return `${place}${relativeOf(file)}`;
}

/**
 * Small thumbnail icon for a generated image output row. Requests its bytes only once the row enters the viewport,
 * falling back to the gallery icon while waiting or if the read fails.
 */
function OutputImageThumb({ src, onVisible }: { src?: string; onVisible: () => void }) {
    const ref = useRef<HTMLSpanElement>(null);
    const onVisibleRef = useRef(onVisible);
    onVisibleRef.current = onVisible;

    useEffect(() => {
        if (src) return;
        const element = ref.current;
        if (!element || typeof IntersectionObserver === 'undefined') return;
        const observer = new IntersectionObserver(
            entries => {
                if (entries.some(entry => entry.isIntersecting)) {
                    observer.disconnect();
                    onVisibleRef.current();
                }
            },
            { rootMargin: '64px' }
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, [src]);

    return (
        <span ref={ref} className={styles.thumb} aria-hidden>
            {src ? <img src={src} alt="" className={styles.thumbImage} /> : <Gallery />}
        </span>
    );
}

/** The Info group for what the chat's work produced: the files, folders, links and generated images its agents added, and those of its tasks. A chat with none has no group. */
export const SummaryOutputs = observer(function SummaryOutputs({ chat }: { chat: Chat }) {
    const root = useRootStore();
    const project = useProjectState();
    const transport = usePlaceTransport();
    const closeSummary = useCloseSummary();
    const { outputs, images, remove } = useChatOutputs(chat.id);
    const { items: requests, settled } = useChatPullRequests({ projectId: project.id, chatId: chat.id });
    const { source } = project;
    const { folders } = project.project;
    const tasks = project.tasksOfChat(chat.id);
    const listed = new Set(requests.map(({ link }) => link.url));
    const isSourceControlShown = infoPanelPreferences.isShown('changes');
    const savedCopyKeys = useMemo(
        () => new Set(images.flatMap(image => (image.file ? [referenceKey(image.file)] : []))),
        [images]
    );
    const entries = chatOutputEntries(
        outputs,
        source ? withLocalFolders(tasks, [...source.folders.values()], folders) : tasks,
        // Until the first read ends, a pull request waits, so it does not show here and then move.
        url => isSourceControlShown && (!settled || listed.has(url)),
        id => project.chats.get(id)?.title
    ).filter(entry => !savedCopyKeys.has(entry.key));

    const place = chatPlace(folders, chat, chatFolder(project.chats, folders, chat.id)?.folder);
    const placeReady = isPlaceReady(place);

    // Build all previewable gallery sources (generated images + ordinary image file outputs in the chat's place).
    const gallerySources = useMemo(() => {
        const items: GallerySource[] = [];

        for (const item of images) {
            const key = imageRowKey(item.id);
            const savedPath = item.file ? savedFilePath(item.file, folders, project.referenceFolders) : undefined;
            items.push({
                key,
                label: item.image.title,
                alt: item.image.title,
                ...(savedPath && { description: savedPath }),
                previewKey: `tool:${item.image.runId}:${item.image.itemId}:${item.image.imageId}`,
                load: async signal => {
                    if (!ALLOWED_TOOL_MIMES.has(item.image.mimeType)) throw new Error('Unsupported image type');
                    const blob = await transport.getToolImage(
                        item.image.runId,
                        item.image.itemId,
                        item.image.imageId,
                        signal
                    );
                    if (blob.type !== item.image.mimeType || blob.size === 0 || blob.size > MAX_TOOL_IMAGE_BYTES)
                        throw new Error('Invalid image');
                    return blob;
                },
            });
        }

        for (const entry of entries) {
            const { reference } = entry;
            if (isUrlReference(reference) || isFolderReference(reference)) continue;
            const relative = relativeOf(reference);
            const mime = imageMimeOfPath(relative);
            if (!mime || reference.folderId !== place.folder.id || !placeReady) continue;
            const view = referenceView(reference, folders);
            items.push({
                key: entry.key,
                label: view.name,
                alt: view.name,
                ...(view.hint !== view.name && { description: view.hint }),
                previewKey: `file:${project.id}:${place.folder.id}:${place.workspace?.id ?? ''}:${relative}`,
                load: async signal => {
                    const file = await transport
                        .fileSystem(project.id, place.folder.id, place.workspace?.id)
                        .read(relative, signal);
                    if (file.kind !== 'binary' || file.blob.size === 0) throw new Error('Image unavailable');
                    return new Blob([file.blob], { type: mime });
                },
            });
        }

        return items;
    }, [
        images,
        entries,
        folders,
        project.referenceFolders,
        project.id,
        place.folder.id,
        place.workspace?.id,
        placeReady,
        transport,
    ]);

    const sourceByKey = useMemo(() => new Map(gallerySources.map(item => [item.key, item] as const)), [gallerySources]);
    const sourceByKeyRef = useRef(sourceByKey);
    sourceByKeyRef.current = sourceByKey;

    const urlsRef = useRef(new Map<string, string>());
    const inflightRef = useRef(new Map<string, { cancel: () => void; promise: Promise<string> }>());
    const [loadedUrls, setLoadedUrls] = useState<Record<string, string>>({});
    const [loadErrors, setLoadErrors] = useState<Record<string, string>>({});
    const [lightboxKey, setLightboxKey] = useState<string | null>(null);
    const lightboxKeyRef = useRef(lightboxKey);
    lightboxKeyRef.current = lightboxKey;
    const openingKeyRef = useRef<string | null>(null);

    // Revoke all object URLs and abort pending loads when the transport or project changes, or on unmount.
    useEffect(() => {
        return () => {
            for (const pending of inflightRef.current.values()) pending.cancel();
            inflightRef.current.clear();
            for (const url of urlsRef.current.values()) URL.revokeObjectURL(url);
            urlsRef.current.clear();
            setLoadedUrls({});
            setLoadErrors({});
            setLightboxKey(null);
        };
    }, [transport, project.id]);

    // Release object URLs for outputs that were removed from the list.
    useEffect(() => {
        const valid = new Set(gallerySources.map(item => item.key));
        let changed = false;
        for (const [key, url] of urlsRef.current) {
            if (!valid.has(key)) {
                URL.revokeObjectURL(url);
                urlsRef.current.delete(key);
                changed = true;
            }
        }
        for (const [key, pending] of inflightRef.current) {
            if (!valid.has(key)) {
                pending.cancel();
                inflightRef.current.delete(key);
            }
        }
        if (changed) {
            setLoadedUrls(current => {
                const next = { ...current };
                for (const key of Object.keys(next)) if (!valid.has(key)) delete next[key];
                return next;
            });
            setLoadErrors(current => {
                const next = { ...current };
                for (const key of Object.keys(next)) if (!valid.has(key)) delete next[key];
                return next;
            });
        }
        if (lightboxKeyRef.current && !valid.has(lightboxKeyRef.current)) {
            setLightboxKey(null);
        }
    }, [gallerySources]);

    const loadKey = useCallback(
        (key: string): Promise<string> => {
            const cached = urlsRef.current.get(key);
            if (cached) return Promise.resolve(cached);

            const existing = inflightRef.current.get(key);
            if (existing) return existing.promise;

            const source = sourceByKeyRef.current.get(key);
            if (!source) return Promise.reject(new Error('Image unavailable'));

            const request = requestPreview(transport, source.previewKey, source.load);
            const promise = request.promise
                .then(blob => {
                    inflightRef.current.delete(key);
                    const url = URL.createObjectURL(blob);
                    const previous = urlsRef.current.get(key);
                    if (previous) URL.revokeObjectURL(previous);
                    urlsRef.current.set(key, url);
                    setLoadedUrls(current => (current[key] === url ? current : { ...current, [key]: url }));
                    setLoadErrors(current => {
                        if (!(key in current)) return current;
                        const next = { ...current };
                        delete next[key];
                        return next;
                    });
                    return url;
                })
                .catch(error => {
                    inflightRef.current.delete(key);
                    throw error;
                });
            inflightRef.current.set(key, { cancel: request.cancel, promise });
            return promise;
        },
        [transport]
    );

    const titleOf = usePullRequestTitles(entries.map(({ reference }) => reference));

    const handleLightboxSelect = useCallback(
        (selected: LightboxImage) => {
            const key = selected.id;
            if (!key || urlsRef.current.has(key) || openingKeyRef.current === key) return;
            void loadKey(key).catch(() => {
                const message = m.desktop_output_image_load_failed();
                setLoadErrors(current => ({ ...current, [key]: message }));
                toast.error({ message });
            });
        },
        [loadKey]
    );

    const openImageOutput = useCallback(
        async (item: ChatImageOutput) => {
            const key = imageRowKey(item.id);
            if (urlsRef.current.has(key)) {
                setLightboxKey(key);
                return;
            }
            setLoadErrors(current => {
                if (!(key in current)) return current;
                const next = { ...current };
                delete next[key];
                return next;
            });
            openingKeyRef.current = key;
            setLightboxKey(key);
            try {
                await loadKey(key);
            } catch {
                toast.error({ message: m.desktop_output_image_load_failed() });
                setLightboxKey(current => (current === key ? null : current));
            } finally {
                if (openingKeyRef.current === key) openingKeyRef.current = null;
            }
        },
        [loadKey]
    );

    const openEntry = useCallback(
        async (entry: OutputEntry) => {
            const { reference } = entry;
            if (!isUrlReference(reference) && !isFolderReference(reference) && imageMimeOfPath(relativeOf(reference))) {
                if (sourceByKeyRef.current.has(entry.key)) {
                    try {
                        await loadKey(entry.key);
                        setLightboxKey(entry.key);
                        return;
                    } catch {
                        // Fall back to opening the reference in the Files tab when the image cannot be read from the place.
                    }
                }
            }

            if (await openReference(root, project, reference)) closeSummary();
        },
        [loadKey, root, project, closeSummary]
    );

    const lightboxGallery = useMemo<LightboxImage[]>(
        () =>
            gallerySources.map(item => ({
                id: item.key,
                src: loadedUrls[item.key],
                alt: item.alt,
                label: item.label,
                ...(item.description && { description: item.description }),
                ...(loadErrors[item.key] && { error: loadErrors[item.key] }),
            })),
        [gallerySources, loadedUrls, loadErrors]
    );

    const activeLightbox = lightboxKey ? lightboxGallery.find(item => item.id === lightboxKey) : undefined;

    if (entries.length === 0 && images.length === 0) return null;

    return (
        <SummaryGroup title={m.desktop_workspace_outputs()} collapseId="outputs">
            <Collapsible as="Fragment" defaultOpen>
                <ComposerBannerList label={m.desktop_workspace_outputs()}>
                    {entries.map(entry => {
                        const { key, reference, origin, own } = entry;
                        // A folder of the backend that this device does not have: the row says where the file is and does not open it.
                        const isElsewhere =
                            !isUrlReference(reference) &&
                            !folders.some(folder => folder.id === reference.folderId) &&
                            project.referenceFolders.some(folder => folder.id === reference.folderId);
                        const view = referenceView(
                            reference,
                            isElsewhere ? project.referenceFolders : folders,
                            titleOf
                        );
                        const { name, icon, hint } = view;
                        const opens = view.opens && !isElsewhere;

                        return (
                            <GridListItem
                                key={key}
                                id={key}
                                textValue={origin ? `${name}, ${origin}` : name}
                                icon={icon}
                                onAction={opens ? () => void openEntry(entry) : undefined}
                                className={styles.row}
                                endAffix={
                                    (origin || own) && (
                                        <span className={styles.end}>
                                            {origin && (
                                                <Text
                                                    variant="xs"
                                                    color="secondary"
                                                    className={styles.origin}
                                                    title={origin}
                                                    data-show={own && listBoxItemDataShow.itemRest}
                                                >
                                                    {origin}
                                                </Text>
                                            )}
                                            {own && (
                                                <RowControls data-show={listBoxItemDataShow.itemBoth}>
                                                    <RowActionButton
                                                        icon={<Close />}
                                                        label={m.desktop_remove_reference_named({ name })}
                                                        onPress={() => void remove(own)}
                                                    />
                                                </RowControls>
                                            )}
                                        </span>
                                    )
                                }
                            >
                                <Text
                                    slot="label"
                                    variant="xs"
                                    className={styles.name}
                                    title={hint}
                                    data-muted={opens ? undefined : true}
                                >
                                    {name}
                                </Text>
                            </GridListItem>
                        );
                    })}
                    {images.map(item => {
                        const key = imageRowKey(item.id);
                        const name = item.image.title;
                        const origin =
                            item.sourceChatId && (project.chats.get(item.sourceChatId)?.title ?? item.sourceTitle);
                        const hint = item.file ? savedFilePath(item.file, folders, project.referenceFolders) : name;

                        return (
                            <GridListItem
                                key={key}
                                id={key}
                                textValue={origin ? `${name}, ${origin}` : name}
                                icon={
                                    <OutputImageThumb
                                        src={loadedUrls[key]}
                                        onVisible={() => {
                                            void loadKey(key).catch(() => undefined);
                                        }}
                                    />
                                }
                                onAction={() => void openImageOutput(item)}
                                className={styles.row}
                                endAffix={
                                    <span className={styles.end}>
                                        {origin && (
                                            <Text
                                                variant="xs"
                                                color="secondary"
                                                className={styles.origin}
                                                title={origin}
                                                data-show={listBoxItemDataShow.itemRest}
                                            >
                                                {origin}
                                            </Text>
                                        )}
                                        <RowControls data-show={listBoxItemDataShow.itemBoth}>
                                            <RowActionButton
                                                icon={<Close />}
                                                label={m.desktop_remove_reference_named({ name })}
                                                onPress={() => void remove(item)}
                                            />
                                        </RowControls>
                                    </span>
                                }
                            >
                                <Text slot="label" variant="xs" className={styles.name} title={hint}>
                                    {name}
                                </Text>
                            </GridListItem>
                        );
                    })}
                </ComposerBannerList>
            </Collapsible>
            <Lightbox
                id={activeLightbox?.id}
                src={activeLightbox?.src}
                alt={activeLightbox?.alt ?? ''}
                label={activeLightbox?.label}
                description={activeLightbox?.description}
                error={activeLightbox?.error}
                gallery={lightboxGallery}
                isOpen={activeLightbox !== undefined}
                onOpenChange={open => {
                    if (!open) setLightboxKey(null);
                }}
                onSelect={handleLightboxSelect}
            />
        </SummaryGroup>
    );
});
