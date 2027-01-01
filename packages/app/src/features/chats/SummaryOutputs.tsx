import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { Collapsible } from '@clowdy/components/Collapsible';
import { Lightbox, type LightboxImage } from '@clowdy/components/Lightbox';
import {
    GridListItem,
    listBoxItemDataShow,
    Menu,
    MenuItem,
    RowActionButton,
    RowControls,
} from '@clowdy/components/List';
import { Popover, PopoverScroll, useRowContextMenu } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowDown, Close, Gallery } from '@clowdy/icons/14';
import { DEFAULT_TASK_REFERENCE_FOLDER_ID, folderNames, parsePullRequestUrl } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { TaskPreview } from '../../shared/TaskPreview';
import { useTaskPreviewStart } from '../../shared/useTaskPreviewStart';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { requestPreview } from '../../stream/previewRequests';
import { chatFolder } from '../agents/agentTree';
import { useChatPullRequests } from '../changes/chatPullRequests';
import { canDownloadRemoteFile, downloadImageBlob, downloadPlaceFile } from '../files/downloadFile';
import { chatPlace, isPlaceReady, type Place } from '../sidePanel/currentPlace';
import { usePullRequestTitles } from '../tasks/pullRequestTitles';
import { referenceView } from '../tasks/referenceView';
import { openReference, sharedReferenceFoldersOnDevice } from '../tasks/taskNav';
import { isFolderReference, isUrlReference, referenceKey, relativeOf } from '../tasks/taskReferences';
import { ComposerBannerList } from './ComposerBanner';
import { infoPanelPreferences } from './infoPanelPreferences';
import styles from './SummaryOutputs.module.css';
import { SummaryGroup } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { useChatOutputs } from './useChatOutputs';

import type {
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
    /** A reference in the chat's folder catalog, when its checkout is known on this device. */
    displayReference: TaskReference;
    /** The title of the thread that added the output. */
    origin?: string;
    task?: Pick<Task, 'id' | 'key' | 'title'>;
    /** The chat's own entry, which can be taken off here. One of a task is taken off on the task. */
    own?: ChatOutput;
}

interface GallerySource {
    original?: true;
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
    tasks: readonly Pick<Task, 'id' | 'key' | 'title' | 'references'>[],
    isListed: (pullRequestUrl: string) => boolean,
    titleOf: (chatId: string) => string | undefined = () => undefined,
    displayReferenceOf: (reference: TaskReference) => TaskReference = reference => reference
): OutputEntry[] {
    const entries = new Map<string, OutputEntry>();

    for (const own of outputs) {
        const key = referenceKey(own.output);
        const origin = own.sourceChatId && (titleOf(own.sourceChatId) ?? own.sourceTitle);

        entries.set(key, { key, reference: own.output, displayReference: own.output, origin, own });
    }

    for (const { id, key: taskKey, title, references } of tasks) {
        for (const reference of references ?? []) {
            const displayReference = displayReferenceOf(reference);
            const key = referenceKey(displayReference);
            const request = reference.kind === 'url' ? parsePullRequestUrl(reference.url)?.url : undefined;

            if (!entries.has(key) && !(request && isListed(request)))
                entries.set(key, { key, reference, displayReference, task: { id, key: taskKey, title } });
        }
    }

    return [...entries.values()];
}

/** Uses the device's folder IDs to display and coalesce outputs. */
export function displayReferenceIn(defaultFolderId: string, sharedFolders?: ReadonlyMap<string, ProjectFolder>) {
    return (reference: TaskReference): TaskReference =>
        isUrlReference(reference)
            ? reference
            : {
                  ...reference,
                  folderId:
                      reference.folderId === DEFAULT_TASK_REFERENCE_FOLDER_ID
                          ? defaultFolderId
                          : (sharedFolders?.get(reference.folderId)?.id ?? reference.folderId),
              };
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
    const ui = useProjectUi();
    const transport = usePlaceTransport();
    const closeSummary = useCloseSummary();
    const previewStart = useTaskPreviewStart();
    const { outputs, images, remove } = useChatOutputs(chat.id);
    const { items: requests, settled } = useChatPullRequests({ projectId: project.id, chatId: chat.id });
    const { source } = project;
    const nativeProject = project.project;
    const { folders } = nativeProject;
    const place = chatPlace(folders, chat, chatFolder(project.chats, folders, chat.id)?.folder);
    const placeReady = isPlaceReady(place);
    const tasks = project.tasksOfChat(chat.id);
    const catalog = source?.folderCatalog;
    const hasNamedSharedOutputs = tasks.some(task =>
        task.references?.some(reference => !isUrlReference(reference) && source?.folders.has(reference.folderId))
    );
    const [sharedFolders, setSharedFolders] = useState<{
        project: typeof nativeProject;
        transport: typeof transport;
        catalog: typeof catalog;
        folders: Map<string, ProjectFolder>;
    }>();
    useEffect(() => {
        if (!source || !catalog?.length || !hasNamedSharedOutputs) return;
        let active = true;
        void sharedReferenceFoldersOnDevice(root, source.target, catalog, nativeProject, transport).then(folders => {
            if (active) setSharedFolders({ project: nativeProject, transport, catalog, folders });
        });
        return () => {
            active = false;
        };
    }, [root, source, catalog, nativeProject, transport, hasNamedSharedOutputs]);
    const deviceFolders =
        sharedFolders?.project === nativeProject &&
        sharedFolders.transport === transport &&
        sharedFolders.catalog === catalog
            ? sharedFolders.folders
            : undefined;
    const listed = new Set(requests.map(({ link }) => link.url));
    const isSourceControlShown = infoPanelPreferences.isShown('changes');
    const savedCopyKeys = useMemo(
        () => new Set(images.flatMap(image => (image.file ? [referenceKey(image.file)] : []))),
        [images]
    );
    const allEntries = chatOutputEntries(
        outputs,
        tasks,
        // Until the first read ends, a pull request waits, so it does not show here and then move.
        url => isSourceControlShown && (!settled || listed.has(url)),
        id => project.chats.get(id)?.title,
        source && displayReferenceIn(place.folder.id, deviceFolders)
    ).filter(entry => !savedCopyKeys.has(entry.key));
    const { showTaskOutputs } = infoPanelPreferences;
    const entries = showTaskOutputs ? allEntries : allEntries.filter(entry => !entry.task);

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
                original: item.image.original,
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

        for (const { displayReference: reference, key } of entries) {
            if (isUrlReference(reference) || isFolderReference(reference)) continue;
            const relative = relativeOf(reference);
            const mime = imageMimeOfPath(relative);
            if (!mime || reference.folderId !== place.folder.id || !placeReady) continue;
            const view = referenceView(reference, folders);
            items.push({
                key,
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
    const selectedRead = useRef<{ controller: AbortController; src?: string } | null>(null);
    const [verifiedOriginal, setVerifiedOriginal] = useState<{ key: string; src: string } | null>(null);
    const clearSelectedRead = useCallback(() => {
        const read = selectedRead.current;
        read?.controller.abort();
        if (read?.src) URL.revokeObjectURL(read.src);
        selectedRead.current = null;
    }, []);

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
            clearSelectedRead();
            setVerifiedOriginal(null);
        };
    }, [transport, project.id, clearSelectedRead]);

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
                    if (!source.original) {
                        setLoadErrors(current => {
                            if (!(key in current)) return current;
                            const next = { ...current };
                            delete next[key];
                            return next;
                        });
                    }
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
            if (!key) return;

            clearSelectedRead();
            const read: { controller: AbortController; src?: string } = { controller: new AbortController() };
            selectedRead.current = read;
            setVerifiedOriginal(null);
            setLoadErrors(current => {
                if (!(key in current)) return current;
                const next = { ...current };
                delete next[key];
                return next;
            });

            const failed = () => {
                if (read.controller.signal.aborted) return;
                const message = m.desktop_output_image_load_failed();
                setLoadErrors(current => ({ ...current, [key]: message }));
                toast.error({ message });
                setLightboxKey(current => (current === key ? null : current));
            };
            const source = sourceByKeyRef.current.get(key);
            if (source?.original) {
                void source.load(read.controller.signal).then(blob => {
                    if (read.controller.signal.aborted) return;
                    const src = URL.createObjectURL(blob);
                    read.src = src;
                    setVerifiedOriginal({ key, src });
                }, failed);
            } else {
                void loadKey(key).catch(failed);
            }
        },
        [clearSelectedRead, loadKey]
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

            if (await openReference(root, project, reference, { place, transport })) closeSummary();
        },
        [loadKey, root, project, place, transport, closeSummary]
    );

    const lightboxGallery = useMemo<LightboxImage[]>(
        () =>
            gallerySources.map(item => ({
                id: item.key,
                src: item.original
                    ? verifiedOriginal?.key === item.key
                        ? verifiedOriginal.src
                        : undefined
                    : loadedUrls[item.key],
                ...(item.original && !loadErrors[item.key] && { thumbSrc: loadedUrls[item.key] }),
                alt: item.alt,
                label: item.label,
                ...(item.description && { description: item.description }),
                ...(loadErrors[item.key] && { error: loadErrors[item.key] }),
            })),
        [gallerySources, loadedUrls, loadErrors, verifiedOriginal]
    );

    const activeLightbox = lightboxKey ? lightboxGallery.find(item => item.id === lightboxKey) : undefined;
    const canDownload = canDownloadRemoteFile(transport);

    const downloadEntryOf = useCallback(
        (entry: OutputEntry): (() => void) | undefined => {
            if (!canDownload) return undefined;
            const reference = entry.displayReference;
            if (isUrlReference(reference) || isFolderReference(reference)) return undefined;
            const targetPlace: Place | undefined =
                reference.folderId === place.folder.id
                    ? placeReady
                        ? place
                        : undefined
                    : (() => {
                          const folder = folders.find(candidate => candidate.id === reference.folderId);
                          return folder ? { folder } : undefined;
                      })();
            if (!targetPlace) return undefined;
            return () => void downloadPlaceFile(transport, project.id, targetPlace, relativeOf(reference));
        },
        [canDownload, folders, place, placeReady, project.id, transport]
    );

    const downloadGalleryImage = useCallback((key: string) => {
        const source = sourceByKeyRef.current.get(key);
        if (!source) return;
        void downloadImageBlob(source.label, () => source.load(new AbortController().signal));
    }, []);

    const entryByKey = useMemo(() => new Map(entries.map(entry => [entry.key, entry] as const)), [entries]);
    const imageByKey = useMemo(() => new Map(images.map(item => [imageRowKey(item.id), item] as const)), [images]);

    const menuActionsFor = useCallback(
        (key: string | undefined) => {
            if (!key) return null;
            const entry = entryByKey.get(key);
            if (entry) {
                const download = downloadEntryOf(entry);
                const removeOwn = entry.own ? () => void remove(entry.own!) : undefined;
                if (!download && !removeOwn) return null;
                return { download, remove: removeOwn };
            }
            const image = imageByKey.get(key);
            if (image) {
                const download = canDownload && sourceByKey.has(key) ? () => downloadGalleryImage(key) : undefined;
                return { download, remove: () => void remove(image) };
            }
            return null;
        },
        [canDownload, downloadEntryOf, downloadGalleryImage, entryByKey, imageByKey, remove, sourceByKey]
    );

    const rowMenu = useRowContextMenu({
        rowSelector: '[role="row"][data-key]',
        isKnown: key => menuActionsFor(key) !== null,
    });
    const activeRowActions = rowMenu.isOpen ? menuActionsFor(rowMenu.rowKey) : null;

    if (allEntries.length === 0 && images.length === 0) return null;

    const showTaskFilter = !infoPanelPreferences.isCollapsed('outputs') && allEntries.some(entry => entry.task);

    return (
        <SummaryGroup
            title={m.desktop_workspace_outputs()}
            collapseId="outputs"
            summary={
                showTaskFilter && (
                    <Checkbox
                        size="xs"
                        color="contrast"
                        className={styles.taskFilter}
                        isSelected={showTaskOutputs}
                        onChange={shown => infoPanelPreferences.setShowTaskOutputs(shown)}
                    >
                        {m.desktop_outputs_from_tasks()}
                    </Checkbox>
                )
            }
        >
            <Collapsible as="Fragment" defaultOpen>
                <div {...rowMenu.areaProps}>
                    <ComposerBannerList
                        label={m.desktop_workspace_outputs()}
                        renderEmptyState={() => (
                            <Text variant="xs" color="secondary" className={styles.empty}>
                                {m.desktop_outputs_no_chat_outputs()}
                            </Text>
                        )}
                    >
                        {entries.map(entry => {
                            const { key, displayReference: reference, origin, own, task } = entry;
                            const sharedFile =
                                source && task && !isUrlReference(entry.reference) ? entry.reference : null;
                            const usesSharedFolder =
                                !isUrlReference(reference) && !folders.some(folder => folder.id === reference.folderId);
                            const view = referenceView(
                                reference,
                                usesSharedFolder ? project.referenceFolders : folders,
                                titleOf
                            );
                            const { name, icon, hint } = view;
                            const opens = view.opens || sharedFile !== null;
                            const sourceName = task?.key ?? origin;
                            const currentTask = task && project.taskById(task.id);
                            const status =
                                currentTask && project.statuses.find(status => status.id === currentTask.statusId);

                            return (
                                <GridListItem
                                    key={key}
                                    id={key}
                                    textValue={sourceName ? `${name}, ${sourceName}` : name}
                                    icon={icon}
                                    onAction={opens ? () => void openEntry(entry) : undefined}
                                    className={styles.row}
                                    endAffix={
                                        (task || origin || own) && (
                                            <span className={styles.end}>
                                                {task && (
                                                    <RowControls>
                                                        <TaskPreview
                                                            title={currentTask?.title ?? task.title}
                                                            description={currentTask?.description}
                                                            status={status}
                                                            start={previewStart(task.id, closeSummary)}
                                                            placement="left"
                                                        >
                                                            {previewId => (
                                                                <Button
                                                                    variant="inline"
                                                                    className={styles.task}
                                                                    aria-describedby={previewId}
                                                                    onPress={() => {
                                                                        ui.openTask(task.id);
                                                                        closeSummary();
                                                                    }}
                                                                >
                                                                    {task.key}
                                                                </Button>
                                                            )}
                                                        </TaskPreview>
                                                    </RowControls>
                                                )}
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
                                        title={sharedFile && !view.opens ? relativeOf(sharedFile) : hint}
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
                                            src={loadErrors[key] ? undefined : loadedUrls[key]}
                                            onVisible={() => {
                                                void loadKey(key).catch(() => undefined);
                                            }}
                                        />
                                    }
                                    onAction={() => setLightboxKey(key)}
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
                </div>
            </Collapsible>
            {rowMenu.isOpen && activeRowActions && (
                <Popover {...rowMenu.popoverProps} placement="bottom start" spacing="xs">
                    <PopoverScroll>
                        <Menu
                            aria-label={m.desktop_conversation_file_actions()}
                            size="sm"
                            onAction={key => {
                                rowMenu.close();
                                if (key === 'download') activeRowActions.download?.();
                                else if (key === 'remove') activeRowActions.remove?.();
                            }}
                        >
                            {activeRowActions.download && (
                                <MenuItem
                                    id="download"
                                    icon={<ArrowDown aria-hidden="true" />}
                                    textValue={m.desktop_settings_copy_download()}
                                >
                                    {m.desktop_settings_copy_download()}
                                </MenuItem>
                            )}
                            {activeRowActions.remove && (
                                <MenuItem id="remove" icon={<Close aria-hidden="true" />} textValue={m.common_remove()}>
                                    {m.common_remove()}
                                </MenuItem>
                            )}
                        </Menu>
                    </PopoverScroll>
                </Popover>
            )}
            <Lightbox
                id={activeLightbox?.id}
                src={activeLightbox?.src}
                alt={activeLightbox?.alt ?? ''}
                label={activeLightbox?.label}
                description={activeLightbox?.description}
                error={activeLightbox?.error}
                gallery={lightboxGallery}
                isOpen={activeLightbox !== undefined}
                onDownload={
                    canDownload
                        ? image => {
                              if (image.id) downloadGalleryImage(image.id);
                          }
                        : undefined
                }
                onOpenChange={open => {
                    if (!open) {
                        clearSelectedRead();
                        setVerifiedOriginal(null);
                        setLightboxKey(null);
                    }
                }}
                onSelect={handleLightboxSelect}
            />
        </SummaryGroup>
    );
});
