import { Chip } from '@clowdy/components/Chip';
import {
    Collapsible,
    CollapsibleMotionContent,
    CollapsibleTrigger,
    useCollapsible,
} from '@clowdy/components/Collapsible';
import { Lightbox, type LightboxImage } from '@clowdy/components/Lightbox';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Shimmer, ShimmerBlock } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import {
    Archive,
    AttentionTriangle,
    Autopilot,
    Block,
    Book,
    Broom,
    Cloud,
    Commit,
    CommitPull,
    CommitPush,
    CursorClick,
    Desktop,
    Diff,
    Edit,
    Eye,
    FileArrow,
    FilePlus,
    Folder,
    Gallery,
    GitFolder,
    Globe,
    Link,
    List,
    Mcp,
    MemoryCard,
    Merge,
    MergeBase,
    MergeCancel,
    MergeInto,
    Message,
    Move,
    Oclock,
    Page,
    Read,
    Refresh,
    RefreshLeft,
    Revert,
    RobotMessage,
    Search,
    Sort,
    Split,
    Tag,
    Terminal,
    TextCursor,
    Tool,
    Trash,
    Undo,
    Version,
    VersionPlus,
    Vsc,
    WorktreeFolder,
} from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { MAX_TOOL_IMAGE_BYTES } from '@clowdy/protocol';
import { Fragment, use, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../daemon/usePlaceTransport';
import { i18nDaemon } from '../shared/i18nDaemon';
import { NativeSurface } from '../shared/NativeSurface';
import { titleWhenCut } from '../shared/titleWhenCut';
import { WorkingIndicator as ProgressLoader } from '../shared/WorkingIndicator';
import { useRevokeBlobUrl } from './blobUrlRetention';
import { browserNavigationUrl, isVisualAction } from './browserTool';
import { type ClowdyActivity, type ClowdyCommand, clowdyActivity, clowdyCommand } from './clowdyActivity';
import { parseOutput } from './clowdyActivity/output';
import { TaskKeyChip } from './markdown/TaskKeyChip';
import { requestPreview } from './previewRequests';
import { ShellPatch, ShellResultPreview } from './ShellOutput';
import { StreamLinksContext } from './StreamLinks';
import { type ShellActivity, shellActivity, shellActivityLabel } from './shellActivity';
import { shellResult } from './shellResult';
import { isSubagentTool, subagentLabel, subagentName, subagentTitle } from './subagents';
import styles from './ToolCard.module.css';
import { cachedToolPreview, cacheToolPreview, discardToolPreview } from './toolPreviewCache';
import {
    commandOf,
    describeTool,
    firstString,
    inputText,
    isBrowserCall,
    isImageGenerationTool,
    isRecord,
    mcpArguments,
    mcpPayload,
    relativeToolPath,
    type ToolIcon,
    type ToolView,
} from './toolView';

import type { StreamItem, StreamItemBody, ToolImageRef } from '@clowdy/protocol';
import type { ComponentType, CSSProperties, SVGProps } from 'react';
import type { GitIcon } from './gitActivity';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;
export type ToolIconComponent = ComponentType<SVGProps<SVGSVGElement>>;

const TOOL_ICONS: Record<ToolIcon, ComponentType<SVGProps<SVGSVGElement>>> = {
    file: Page,
    read: Read,
    search: Search,
    edit: Edit,
    web: Globe,
    folder: Folder,
    mcp: Mcp,
    terminal: Terminal,
    tool: Tool,
    workspace: WorktreeFolder,
    clock: Oclock,
    skill: Book,
    stop: Block,
    click: CursorClick,
    drag: Move,
    type: TextCursor,
    scroll: Sort,
    look: Eye,
    app: Desktop,
};

function activityIcon(group: string): ComponentType<SVGProps<SVGSVGElement>> {
    switch (group) {
        case 'task':
            return List;
        case 'thread':
            return RobotMessage;
        case 'chat':
            return Message;
        case 'workflow':
            return Autopilot;
        case 'memory':
            return MemoryCard;
        case 'image':
            return Gallery;
        default:
            return Cloud;
    }
}

const GIT_ICONS: Record<GitIcon, ComponentType<SVGProps<SVGSVGElement>>> = {
    commit: Commit,
    push: CommitPush,
    pull: CommitPull,
    fetch: Refresh,
    diff: Diff,
    status: Vsc,
    log: List,
    show: Eye,
    branch: Version,
    'branch-add': VersionPlus,
    'branch-delete': Trash,
    merge: Merge,
    'merge-cancel': MergeCancel,
    rebase: MergeBase,
    'cherry-pick': MergeInto,
    stash: Archive,
    reset: RefreshLeft,
    revert: Revert,
    restore: Undo,
    add: FilePlus,
    rm: Trash,
    mv: FileArrow,
    clean: Broom,
    tag: Tag,
    worktree: WorktreeFolder,
    clone: GitFolder,
    remote: Link,
    search: Search,
    bisect: Split,
    submodule: Folder,
};

function gitActivityIcon(icon: GitIcon): ComponentType<SVGProps<SVGSVGElement>> {
    return GIT_ICONS[icon];
}

/** Read the title only as an option, never as another option's value. */
function threadTitle(args: string[]): string | undefined {
    let title: string | undefined;
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--json' || arg === '--worktree') continue;
        if (!arg.startsWith('--')) return undefined;
        const equals = arg.indexOf('=');
        const flag = equals < 0 ? arg : arg.slice(0, equals);
        const value = equals < 0 ? args[++index] : arg.slice(equals + 1);
        if (value === undefined) return undefined;
        if (flag === '--title') {
            if (title !== undefined) return undefined;
            title = value;
        }
    }
    return title;
}

function commandTitle(command: ClowdyCommand, call: ToolBody): string {
    if (command.group === 'thread' && command.operation === 'spawn') {
        const output = call.state === 'done' && !call.error ? parseOutput(call.output) : undefined;
        const completed = typeof output?.threadId === 'string' && typeof output.title === 'string';
        const title = completed ? output.title : threadTitle(command.args);
        return `${call.state === 'running' ? 'Starting thread' : completed ? 'Started thread' : 'Thread spawn'}${title ? `: ${title}` : ''}`;
    }
    return `Clowdy ${command.group} ${command.operation}`;
}

/** Beyond this a payload is cut: a stream should stay light, and nobody reads past it in a card. */
const MAX_PAYLOAD_CHARS = 20_000;

function payloadText(value: unknown): string {
    const text = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '');

    return text.length > MAX_PAYLOAD_CHARS
        ? `${text.slice(0, MAX_PAYLOAD_CHARS)}\n… ${text.length - MAX_PAYLOAD_CHARS} more characters`
        : text;
}

/** A block of the opened call. A call with one block needs no label: what it is, is plain. */
function Section({
    label,
    text,
    items,
    danger,
}: {
    label?: string;
    text?: string;
    items?: readonly [string, unknown][];
    danger?: boolean;
}) {
    return (
        <div className={styles.section}>
            {label && (
                <Text variant="xs" color="secondary" transform="uppercase">
                    {label}
                </Text>
            )}
            {items ? (
                <dl className={styles.args}>
                    {items.map(([key, value]) => (
                        <Fragment key={key}>
                            <dt>{key}</dt>
                            <dd>{payloadText(value)}</dd>
                        </Fragment>
                    ))}
                </dl>
            ) : (
                <pre className={styles.pre} data-danger={danger || undefined}>
                    {text}
                </pre>
            )}
        </div>
    );
}

/** What the call is called: shimmering while it runs, with the reason on hover when it failed. */
function Title({
    verb,
    state,
    reason,
    focusable,
}: {
    verb: string;
    state: ToolBody['state'];
    reason?: string;
    focusable?: boolean;
}) {
    if (!verb) return null;

    if (state === 'running')
        return (
            <Shimmer as="span" className={styles.label} duration={1}>
                {verb}
            </Shimmer>
        );

    if (state === 'error' && !focusable) return <Text className={styles.label}>{verb}</Text>;

    if (state === 'error') {
        return (
            <Tooltip content={reason?.trim() || m.desktop_conversation_this_action_failed()} wrapTrigger>
                <Text className={styles.label} tabIndex={focusable ? 0 : undefined}>
                    {verb}
                </Text>
            </Tooltip>
        );
    }

    return <Text className={styles.label}>{verb}</Text>;
}

/** Resolve the icon a tool call renders in a row or group strip. */
export function toolCallIcon(
    call: ToolBody,
    resolved?: { clowdy?: ClowdyCommand; shell?: ShellActivity; view?: ToolView }
): ToolIconComponent {
    const clowdy = resolved && 'clowdy' in resolved ? resolved.clowdy : clowdyCommand(call.name, call.input);
    if (clowdy) return activityIcon(clowdy.group);

    const view = resolved?.view ?? describeTool(call.name, call.input, call.output, call);
    const shell =
        resolved && 'shell' in resolved
            ? resolved.shell
            : view.fileOperation
              ? undefined
              : shellActivity(call.name, call.input);
    const action = shell?.actions.length === 1 ? shell.actions[0] : undefined;

    if (action?.gitIcon) return gitActivityIcon(action.gitIcon);
    if (action?.kind === 'search' || action?.kind === 'find') return Search;
    if (action?.kind === 'read') return Read;
    if (action?.kind === 'list') return Folder;
    if (action?.kind === 'editor') return Desktop;
    if (action?.kind === 'test' || action?.kind === 'lint' || action?.kind === 'typecheck') return List;

    return TOOL_ICONS[view.icon];
}

export function toolHeaderLabel(
    call: ToolBody,
    cwd?: string,
    resolved?: { clowdy?: ClowdyCommand; shell?: ShellActivity; view?: ToolView }
): { verb: string; target?: string; expandable: boolean } {
    if (isSubagentTool(call.name)) {
        const description = firstString(call.input, ['description']);
        const label = subagentLabel(subagentName(call.input));
        return {
            verb: description ?? subagentTitle(label, call.state === 'running'),
            expandable: false,
        };
    }

    const view = resolved?.view ?? describeTool(call.name, call.input, call.output, call);
    const clowdy = resolved && 'clowdy' in resolved ? resolved.clowdy : clowdyCommand(call.name, call.input);
    const shell =
        resolved && 'shell' in resolved
            ? resolved.shell
            : view.fileOperation
              ? undefined
              : shellActivity(call.name, call.input);
    const action = shell?.actions.length === 1 ? shell.actions[0] : undefined;
    const rawTarget = clowdy
        ? undefined
        : shell
          ? action?.target
          : view.icon === 'terminal' && view.verb
            ? undefined
            : view.target;
    const target =
        rawTarget && (view.fileOperation || action?.kind === 'read')
            ? relativeToolPath(rawTarget, shell?.cwd ?? cwd)
            : rawTarget;
    const verb = clowdy
        ? commandTitle(clowdy, call)
        : shell
          ? shellActivityLabel(shell, view.icon === 'terminal' ? view.verb : undefined)
          : view.verb || (view.icon === 'terminal' ? m.desktop_conversation_running_command() : '');

    return { verb, target, expandable: !view.fileOperation };
}

function Header({
    call,
    hasBody,
    clowdy,
    shell,
}: {
    call: ToolBody;
    hasBody: boolean;
    clowdy?: ClowdyCommand;
    shell?: ShellActivity;
}) {
    const { state } = useCollapsible();
    const { cwd } = use(StreamLinksContext);
    const view = describeTool(call.name, call.input, call.output, call);
    const Icon = toolCallIcon(call, { clowdy, shell, view });
    const { verb, target, expandable: fileExpandable } = toolHeaderLabel(call, cwd, { clowdy, shell, view });
    const expandable = fileExpandable && hasBody;

    const content = (
        <>
            <span className={styles.icon} aria-hidden>
                <Icon />
            </span>
            {(verb || target) && (
                <span
                    className={styles.headerText}
                    onPointerEnter={shell && shell.actions.length > 1 ? titleWhenCut(verb) : undefined}
                >
                    <Title
                        verb={verb}
                        state={call.state}
                        reason={call.error === undefined ? undefined : i18nDaemon(call.error, call.errorMessage)}
                        focusable={!expandable}
                    />
                    {target && <code className={styles.chip}>{target}</code>}
                </span>
            )}
            {view.diff && (
                <span className={styles.diff}>
                    <span className={styles.added}>{`+${view.diff.added}`}</span>
                    <span className={styles.removed}>{`−${view.diff.removed}`}</span>
                </span>
            )}
            {expandable && (
                <ChevronDown
                    className={cn('chevron', 'next', styles.chevron)}
                    aria-expanded={state.isExpanded}
                    aria-hidden
                />
            )}
        </>
    );
    return expandable ? (
        <CollapsibleTrigger as="button" className={styles.header}>
            {content}
        </CollapsibleTrigger>
    ) : (
        <div className={cn(styles.header, styles.staticHeader)}>{content}</div>
    );
}

export interface ToolCardProps {
    call: ToolBody;
    item?: StreamItem;
    hideImages?: boolean;
}

/** Only bytes returned by the authenticated daemon route become an image source. */
export function ToolImage({
    image,
    item,
    index,
    thumbnail = false,
    viewed = false,
    gallery,
    onSourceChange,
    onDimensionsChange,
    action = false,
    preview = false,
    plain = false,
}: {
    image: ToolImageRef;
    item: StreamItem;
    index: number;
    thumbnail?: boolean;
    viewed?: boolean;
    gallery?: readonly LightboxImage[];
    onSourceChange?: (key: string, src?: string) => void;
    onDimensionsChange?: (key: string, dimensions?: { width: number; height: number }) => void;
    action?: boolean;
    /** A small picture that opens in full. A shared image supplies its own title. */
    preview?: boolean | string;
    /** A picture with nothing to press, for a card that is pressed as a whole: no lightbox, no tooltip and no retry button (a picture that fails is the globe). Goes with `thumbnail`. */
    plain?: boolean;
}) {
    const transport = usePlaceTransport();
    const { machineContentUnavailable } = use(StreamLinksContext);
    const revokeBlobUrl = useRevokeBlobUrl();
    const [loaded, setLoaded] = useState<{ src: string; entry: ReturnType<typeof cacheToolPreview> }>();
    const [decodedSize, setDecodedSize] = useState<ToolImageRef['dimensions']>();
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const opening = useRef<AbortController | null>(null);
    const { mimeType } = image;
    const requestKey = `tool:${item.runId}:${item.id}:${image.id}`;
    const src = loaded?.src;

    useLayoutEffect(() => {
        let cancelled = false;
        let url: string | undefined;

        setLoaded(undefined);
        setDecodedSize(undefined);
        setFailed(false);
        if (machineContentUnavailable || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mimeType)) {
            setFailed(true);
            return;
        }

        const show = (entry: ReturnType<typeof cacheToolPreview>) => {
            url = URL.createObjectURL(entry.blob);
            setDecodedSize(entry.dimensions);
            setLoaded({ src: url, entry });
        };
        const cached = cachedToolPreview(transport, requestKey);
        const hit = cached?.blob.type === mimeType ? cached : undefined;
        const request = hit
            ? undefined
            : requestPreview(transport, requestKey, signal =>
                  transport.getToolImage(item.runId, item.id, image.id, signal)
              );
        if (hit) show(hit);
        if (request) {
            void request.promise.then(
                blob => {
                    if (cancelled) return;
                    if (blob.type !== mimeType || blob.size === 0 || blob.size > MAX_TOOL_IMAGE_BYTES) {
                        setFailed(true);
                        return;
                    }
                    show(cacheToolPreview(transport, requestKey, blob));
                },
                () => {
                    if (!cancelled) setFailed(true);
                }
            );
        }

        return () => {
            cancelled = true;
            request?.cancel();
            opening.current?.abort();
            opening.current = null;
            if (url) revokeBlobUrl(url);
        };
    }, [
        transport,
        machineContentUnavailable,
        item.runId,
        item.id,
        image.id,
        mimeType,
        attempt,
        revokeBlobUrl,
        requestKey,
    ]);

    const sourceKey = JSON.stringify([item.runId, item.id, image.id, index]);
    useEffect(() => {
        if (src && !failed) onSourceChange?.(sourceKey, src);
        return () => onSourceChange?.(sourceKey);
    }, [src, failed, sourceKey, onSourceChange]);
    useLayoutEffect(() => {
        if (decodedSize) onDimensionsChange?.(sourceKey, decodedSize);
        return () => onDimensionsChange?.(sourceKey);
    }, [decodedSize, sourceKey, onDimensionsChange]);

    const fail = () => {
        discardToolPreview(transport, requestKey, loaded?.entry);
        setFailed(true);
    };
    const previewSize = decodedSize ?? image.dimensions;
    const previewStyle =
        previewSize &&
        ({
            '--preview-natural-width': `${previewSize.width}px`,
            '--preview-ratio': previewSize.width / previewSize.height,
        } as CSSProperties);
    const shimmer = <ShimmerBlock className={styles.previewShimmer} />;

    if (machineContentUnavailable)
        return <span role="status">{m.desktop_image_unavailable({ number: index + 1 })}</span>;

    if (failed && plain)
        return (
            <span
                className={styles.imagePlaceholder}
                role="img"
                aria-label={m.desktop_screenshot_unavailable({ number: index + 1 })}
            >
                <Globe aria-hidden />
            </span>
        );
    if (failed && thumbnail)
        return (
            <button
                type="button"
                className={styles.thumbnail}
                aria-label={m.desktop_image_retry({ number: index + 1 })}
                onClick={() => setAttempt(value => value + 1)}
            >
                <AttentionTriangle className={styles.thumbnailError} size={16} aria-hidden />
            </button>
        );
    if (failed)
        return (
            <span role="status">
                {m.desktop_image_display_failed({ number: index + 1 })}{' '}
                <button type="button" className={styles.retry} onClick={() => setAttempt(value => value + 1)}>
                    {m.common_retry()}
                </button>
            </span>
        );
    if (!src && thumbnail)
        return (
            <span
                className={styles.imagePlaceholder}
                role="status"
                aria-label={m.desktop_image_loading({ number: index + 1 })}
            >
                <ProgressLoader size={14} aria-hidden />
            </span>
        );
    if (!src && preview)
        return (
            <div
                className={styles.preview}
                style={previewStyle}
                role="status"
                aria-label={m.desktop_image_loading({ number: index + 1 })}
            >
                {shimmer}
            </div>
        );
    if (!src) return <span role="status">{m.desktop_image_loading({ number: index + 1 })}</span>;

    if (plain) return <img className={styles.plain} src={src} alt="" onError={fail} />;

    if (preview) {
        const label = typeof preview === 'string' ? preview : m.desktop_action_screenshot({ number: index + 1 });
        const openPreview = async (open: () => void) => {
            if (!image.original || gallery?.some(entry => entry.src === src && entry.verify)) {
                open();
                return;
            }
            if (opening.current) return;

            const controller = new AbortController();
            opening.current = controller;
            try {
                await transport.getToolImage(item.runId, item.id, image.id, controller.signal);
                if (!controller.signal.aborted) open();
            } catch {
                if (!controller.signal.aborted) fail();
            } finally {
                if (opening.current === controller) opening.current = null;
            }
        };
        return (
            <Lightbox src={src} alt={label} gallery={gallery}>
                {open => (
                    <button
                        type="button"
                        className={styles.preview}
                        style={previewStyle}
                        onClick={() => void openPreview(open)}
                        aria-label={m.desktop_image_view_label({
                            image: typeof preview === 'string' ? label : label.toLowerCase(),
                        })}
                    >
                        <img
                            src={src}
                            alt=""
                            onLoad={event => {
                                const { naturalWidth, naturalHeight } = event.currentTarget;
                                if (!loaded || naturalWidth <= 0 || naturalHeight <= 0) return;
                                const dimensions = { width: naturalWidth, height: naturalHeight };
                                loaded.entry.dimensions = dimensions;
                                setDecodedSize(dimensions);
                            }}
                            onError={fail}
                        />
                        {!decodedSize && shimmer}
                    </button>
                )}
            </Lightbox>
        );
    }

    if (thumbnail)
        return (
            <ToolImageThumbnail
                src={src}
                index={index}
                action={action}
                viewed={viewed}
                gallery={gallery}
                onError={fail}
            />
        );

    return <img className={styles.image} src={src} alt={`Tool result ${index + 1}`} onError={fail} />;
}

/** Reuses an already loaded image for the activity strip without another daemon request. */
export function ToolImageThumbnail({
    src,
    index,
    action = false,
    viewed = false,
    gallery,
    onError,
}: {
    src: string;
    index: number;
    action?: boolean;
    viewed?: boolean;
    gallery?: readonly LightboxImage[];
    onError?: () => void;
}) {
    const label = action
        ? m.desktop_action_screenshot({ number: index + 1 })
        : viewed
          ? m.desktop_viewed_image({ number: index + 1 })
          : m.desktop_generated_image({ number: index + 1 });
    return (
        <Lightbox src={src} alt={label} gallery={gallery}>
            {open => {
                const button = (
                    <button
                        type="button"
                        className={styles.thumbnail}
                        onClick={open}
                        aria-label={m.desktop_image_view_label({ image: label.toLowerCase() })}
                    >
                        <img src={src} alt="" onError={onError} />
                    </button>
                );
                return action ? (
                    <Tooltip
                        content={
                            <NativeSurface clickThrough>
                                <div className={styles.hoverCard}>
                                    <img className={styles.hoverImage} src={src} alt="" />
                                </div>
                            </NativeSurface>
                        }
                        className={styles.hoverOverlay}
                        placement="left"
                        delay={250}
                    >
                        {button}
                    </Tooltip>
                ) : (
                    button
                );
            }}
        </Lightbox>
    );
}

function ImageGenerationCard({ call, item }: { call: ToolBody; item: StreamItem }) {
    const [expanded, setExpanded] = useState(false);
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
    const running = call.state === 'running';
    const failed = call.state === 'error' || Boolean(call.imageError);
    const revised =
        typeof call.output === 'string' ? /^Revised prompt:\s*([\s\S]+)$/i.exec(call.output.trim())?.[1] : undefined;
    const prompt = revised?.trim() || firstString(call.input, ['prompt', 'description'])?.trim();
    const providerName = firstString(call.input, ['providerName'])?.trim();
    const fallbackFrom = firstString(call.input, ['fallbackFrom'])?.trim();
    const requestedCount =
        isRecord(call.input) &&
        typeof call.input.count === 'number' &&
        Number.isInteger(call.input.count) &&
        call.input.count > 1
            ? call.input.count
            : 1;
    const images = call.images ?? [];
    const gallery = images.flatMap((image, index) => {
        const src = sources[JSON.stringify([item.runId, item.id, image.id, index])];
        return src ? [{ src, alt: m.desktop_generated_image({ number: index + 1 }) }] : [];
    });
    const title = running
        ? requestedCount > 1
            ? m.desktop_conversation_generating_images({ count: requestedCount })
            : m.desktop_conversation_generating_image()
        : failed
          ? m.desktop_conversation_image_generation_failed()
          : images.length > 1
            ? m.desktop_conversation_generated_images({ count: images.length })
            : images.length
              ? m.desktop_conversation_generated_image()
              : m.desktop_conversation_no_images_returned();

    return (
        <div className={styles.imageCard} data-state={call.state} aria-busy={running}>
            <div className={styles.imageCardRow}>
                <div
                    className={styles.thumbnails}
                    data-count={images.length || 1}
                    style={{ '--n': images.length || 1 } as CSSProperties}
                >
                    {images.length ? (
                        images.map((image, index) => (
                            <div
                                className={styles.thumbnailSlot}
                                style={{ '--i': index } as CSSProperties}
                                key={JSON.stringify([item.runId, item.id, image.id, index])}
                            >
                                <ToolImage
                                    image={image}
                                    item={item}
                                    index={index}
                                    thumbnail
                                    gallery={gallery}
                                    onSourceChange={onSourceChange}
                                />
                            </div>
                        ))
                    ) : (
                        <span className={styles.imagePlaceholder}>
                            {running && <ProgressLoader size={14} aria-hidden />}
                            {!running && <AttentionTriangle className={styles.thumbnailError} size={16} aria-hidden />}
                        </span>
                    )}
                </div>
                <div className={styles.imageCardText}>
                    <div className={styles.imageCardHeader}>
                        {running ? (
                            <Shimmer as="span" className={styles.imageCardTitle} duration={1}>
                                {title}
                            </Shimmer>
                        ) : (
                            <Text className={styles.imageCardTitle}>{title}</Text>
                        )}
                        {providerName && (
                            <Chip size="xs" tone="neutral" className={styles.imageProvider}>
                                {providerName}
                            </Chip>
                        )}
                        {fallbackFrom && (
                            <Text variant="xs" color="secondary" className={styles.imageFallback}>
                                {m.desktop_conversation_image_fallback_from({ provider: fallbackFrom })}
                            </Text>
                        )}
                    </div>
                    {prompt && (
                        <>
                            <p className={styles.prompt} data-clamped={(prompt.length > 120 && !expanded) || undefined}>
                                {prompt}
                            </p>
                            {prompt.length > 120 && (
                                <button
                                    type="button"
                                    className={styles.promptToggle}
                                    aria-expanded={expanded}
                                    onClick={() => setExpanded(value => !value)}
                                >
                                    {expanded
                                        ? m.desktop_conversation_show_less()
                                        : m.desktop_conversation_show_full_prompt()}
                                </button>
                            )}
                        </>
                    )}
                    {(call.imageError || call.error) && (
                        <span className={styles.imageError} role="status">
                            {call.imageError || (call.error && i18nDaemon(call.error, call.errorMessage))}
                        </span>
                    )}
                </div>
            </div>
        </div>
    );
}

/** Image results stay visible even when a call's details are closed. */
export function ToolImages({
    call,
    item,
    hideImages = false,
    skipFirstImage = false,
}: {
    call: ToolBody;
    item: StreamItem;
    hideImages?: boolean;
    skipFirstImage?: boolean;
}) {
    const action = isVisualAction(call) || (skipFirstImage && Boolean(browserNavigationUrl(call)));
    const images = hideImages ? [] : (call.images ?? []).slice(skipFirstImage ? 1 : 0);
    return (
        <>
            {images.length > 0 &&
                (action ? (
                    <div className={styles.images} data-action>
                        {images.map((image, index) => (
                            <ToolImage
                                key={`${image.id}-${index}`}
                                image={image}
                                item={item}
                                index={index + (skipFirstImage ? 1 : 0)}
                                thumbnail
                                action
                            />
                        ))}
                    </div>
                ) : (
                    <Scrollable
                        horizontal
                        vertical={false}
                        scrollbar={false}
                        edgeFade
                        className={styles.imagesScroll}
                        contentClass={styles.images}
                    >
                        {images.map((image, index) => (
                            <ToolImage
                                key={`${image.id}-${index}`}
                                image={image}
                                item={item}
                                index={index + (skipFirstImage ? 1 : 0)}
                            />
                        ))}
                    </Scrollable>
                ))}
            {call.imageError ? (
                <span className={styles.imageError} role="status">
                    {call.imageError}
                </span>
            ) : call.images?.length === 0 ? (
                <span className={styles.imageStatus} role="status">
                    {call.state === 'running' ? 'Waiting for images' : 'No images returned'}
                </span>
            ) : null}
        </>
    );
}

function ActivityText({
    activity,
    task,
}: {
    activity: ClowdyActivity;
    task?: { id: string; key: string; title: string };
}) {
    const { hasChat, onOpenChat } = use(StreamLinksContext);
    const threadId = activity.threadId;
    const openThread = threadId && onOpenChat && hasChat?.(threadId) !== false ? () => onOpenChat(threadId) : undefined;
    return (
        <span className={styles.headerText}>
            <Text className={styles.label}>{activity.before}</Text>
            {task ? <TaskKeyChip task={task} /> : activity.task && <code className={styles.chip}>{activity.task}</code>}
            {activity.after && openThread ? (
                <Chip onPress={openThread}>{activity.after}</Chip>
            ) : (
                activity.after && (
                    <Text className={styles.label} title={activity.after}>
                        {activity.after}
                    </Text>
                )
            )}
        </span>
    );
}

function ActivityDisclosure({ activity }: { activity: ClowdyActivity }) {
    const { state } = useCollapsible();

    return (
        <CollapsibleTrigger
            as="button"
            asChild={false}
            className={styles.disclosure}
            aria-label={`${state.isExpanded ? m.desktop_conversation_hide() : m.desktop_conversation_show()} details: ${activity.before}${activity.task ? ` ${activity.task}` : ''}${activity.after ? ` ${activity.after}` : ''}`}
        >
            {null}
        </CollapsibleTrigger>
    );
}

/** One tool call as a line of the turn, with details available on opening. */
export function ToolCard({ call, item, hideImages = false }: ToolCardProps) {
    const { taskOfKey } = use(StreamLinksContext);
    if (item && isImageGenerationTool(call.name)) return <ImageGenerationCard call={call} item={item} />;
    const activity = clowdyActivity(call.name, call.input, call.output, call.state, call.error);
    const task = activity?.task ? taskOfKey?.(activity.task) : undefined;
    const commandActivity = clowdyCommand(call.name, call.input);
    const ActivityIcon = activityIcon(commandActivity?.group ?? '');
    if (
        activity &&
        task &&
        commandActivity?.group === 'task' &&
        (commandActivity.operation === 'create' ||
            (commandActivity.operation === 'update' && activity.before === 'Updated task'))
    ) {
        return (
            <div className={styles.root}>
                <div className={cn(styles.header, styles.staticHeader)}>
                    <span className={styles.icon} aria-hidden>
                        <ActivityIcon />
                    </span>
                    <ActivityText activity={{ before: activity.before, task: activity.task }} task={task} />
                </div>
            </div>
        );
    }
    // Without a task link there is no way to inspect the result after hiding it.
    if (activity?.details && activity.before !== 'Read task') {
        return (
            <Collapsible className={styles.root}>
                <div className={cn(styles.header, styles.staticHeader)}>
                    <ActivityDisclosure activity={activity} />
                    <span className={styles.icon} aria-hidden>
                        <ActivityIcon />
                    </span>
                    <ActivityText activity={activity} task={task} />
                    <ActivityChevronIcon />
                </div>
                <CollapsibleMotionContent className={styles.collapse}>
                    <div className={styles.content}>
                        <pre className={styles.pre}>{activity.details}</pre>
                    </div>
                </CollapsibleMotionContent>
            </Collapsible>
        );
    }
    if (activity && (!activity.task || task || activity.standalone)) {
        return (
            <div className={styles.root}>
                <div className={cn(styles.header, styles.staticHeader)}>
                    <span className={styles.icon} aria-hidden>
                        <ActivityIcon />
                    </span>
                    <ActivityText activity={activity} task={task} />
                </div>
            </div>
        );
    }
    const hasOutput = call.output !== undefined && call.output !== '';
    // The step that makes a chat's worktree has a log to show and nothing to ask of its input.
    const { log, icon, fileOperation, compactInput, shownKeys } = describeTool(
        call.name,
        call.input,
        call.output,
        call
    );
    const browser = isBrowserCall(call.name);
    const input = isRecord(call.input) ? call.input : undefined;
    const hidesCommand =
        (commandActivity?.group === 'thread' && ['spawn', 'tell'].includes(commandActivity.operation)) ||
        (commandActivity?.group === 'chat' && commandActivity.operation === 'tell') ||
        (commandActivity?.group === 'task' && ['start', 'comment'].includes(commandActivity.operation)) ||
        (commandActivity?.group === 'workflow' && commandActivity.operation === 'run') ||
        (commandActivity?.group === 'board' && commandActivity.operation === 'post');
    const command = icon === 'terminal' && !hidesCommand ? commandOf(call.input) : undefined;
    const shell = commandActivity || fileOperation ? undefined : shellActivity(call.name, call.input);
    const action = shell?.actions.length === 1 ? shell.actions[0] : undefined;
    const result =
        action && call.state !== 'running'
            ? (shellResult(action, call.output) ??
              (action.kind === 'test' && call.state === 'error' ? shellResult(action, call.error) : undefined))
            : undefined;
    const commandOutput = command !== undefined && hasOutput ? payloadText(call.output) : '';
    const commandError =
        call.error && !commandOutput.includes(call.error) ? payloadText(i18nDaemon(call.error, call.errorMessage)) : '';
    const oldText = icon === 'edit' && input && input.old_string;
    const newText = icon === 'edit' && input && (input.new_string ?? input.content);
    const args = icon === 'skill' ? firstString(input, ['args', 'arguments']) : undefined;
    const mcpArgs = !hidesCommand && !log && !compactInput ? mcpArguments(call.name, call.input) : undefined;
    const rawMcpInput =
        !hidesCommand && !log && !compactInput && !mcpArgs ? mcpPayload(call.name, call.input) : undefined;
    const visual = !hideImages && isVisualAction(call) && (call.images?.length ?? 0) > 0;
    // The pictures of a browser call are shown small beside its title and in full when it is opened.
    const shots = browser && item && !hideImages ? (call.images ?? []) : [];
    const blocks: {
        label: string;
        text?: string;
        items?: readonly [string, unknown][];
        danger?: boolean;
        hideLabelWhenAlone?: boolean;
    }[] = [];

    if (command === undefined) {
        const edited = typeof oldText === 'string' || typeof newText === 'string';

        if (typeof oldText === 'string')
            blocks.push({ label: m.desktop_tool_original_text(), text: payloadText(oldText) });
        if (typeof newText === 'string')
            blocks.push({ label: m.desktop_tool_requested_text(), text: payloadText(newText) });
        if (args)
            blocks.push({
                get label() {
                    return m.desktop_conversation_arguments();
                },
                text: payloadText(args),
            });
        if (mcpArgs && mcpArgs.length > 0)
            blocks.push({
                get label() {
                    return m.desktop_conversation_arguments();
                },
                items: mcpArgs,
            });

        // A browser call shows its code alone: its title is the header, and the rest of its input is the daemon's own bookkeeping.
        const body = browser
            ? firstString(call.input, ['code'])
            : rawMcpInput !== undefined
              ? inputText(rawMcpInput)
              : !hidesCommand && !log && !compactInput && !edited && !mcpArgs
                ? inputText(call.input, shownKeys)
                : undefined;

        if (body)
            blocks.push({
                label: browser ? m.desktop_conversation_code() : m.desktop_conversation_input(),
                hideLabelWhenAlone: true,
                text: payloadText(body),
            });
        if (hasOutput)
            blocks.push({
                label: log ? m.desktop_conversation_log() : m.desktop_conversation_output(),
                text: payloadText(call.output),
            });
        if (call.error)
            blocks.push({
                get label() {
                    return m.desktop_conversation_error();
                },
                text: i18nDaemon(call.error, call.errorMessage),
                danger: true,
            });
    }

    const hasBody = command !== undefined || blocks.length > 0 || shots.length > 0;

    return (
        <Collapsible className={styles.root} data-state={call.state} data-visual={visual || undefined}>
            <Header call={call} hasBody={hasBody} clowdy={commandActivity} shell={shell} />
            {item && <ToolImages call={call} item={item} hideImages={hideImages} />}
            {!fileOperation && hasBody && (
                <CollapsibleMotionContent className={styles.collapse}>
                    <div className={styles.content}>
                        {command !== undefined ? (
                            <>
                                {result && result.kind !== 'patch' && (
                                    <ShellResultPreview result={result} cwd={shell?.cwd} />
                                )}
                                <pre className={styles.pre}>
                                    {`$ ${payloadText(command)}`}
                                    {result?.kind === 'patch' && commandOutput === call.output ? (
                                        <>
                                            {'\n\n'}
                                            <ShellPatch lines={result.lines} />
                                        </>
                                    ) : (
                                        commandOutput && `\n\n${commandOutput}`
                                    )}
                                    {commandError && `\n\n${commandError}`}
                                </pre>
                            </>
                        ) : (
                            <>
                                {item && shots.length > 0 && (
                                    <Scrollable
                                        horizontal
                                        vertical={false}
                                        scrollbar={false}
                                        edgeFade
                                        className={styles.previewsScroll}
                                        contentClass={styles.previews}
                                    >
                                        {shots.map((image, index) => (
                                            <ToolImage
                                                key={`${image.id}-${index}`}
                                                image={image}
                                                item={item}
                                                index={index}
                                                preview
                                            />
                                        ))}
                                    </Scrollable>
                                )}
                                {blocks.map(block => (
                                    <Section
                                        key={block.label}
                                        label={
                                            blocks.length === 1 && block.hideLabelWhenAlone ? undefined : block.label
                                        }
                                        text={block.text}
                                        items={block.items}
                                        danger={block.danger}
                                    />
                                ))}
                            </>
                        )}
                    </div>
                </CollapsibleMotionContent>
            )}
        </Collapsible>
    );
}

function ActivityChevronIcon() {
    const { state } = useCollapsible();
    return (
        <ChevronDown className={cn('chevron', 'next', styles.chevron)} aria-expanded={state.isExpanded} aria-hidden />
    );
}
