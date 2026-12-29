import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { FileDiffStat } from '@clowdy/components/DiffStat';
import { PathText } from '@clowdy/components/PathText';
import { Popover, useContextMenu } from '@clowdy/components/Popover';
import { Separator } from '@clowdy/components/Separator';
import { Show } from '@clowdy/components/Show';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { DiffView } from '@clowdy/file-manager/react';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronRight } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { type CSSProperties, useEffect, useId, useRef, useState } from 'react';

import { useProjectState, useProjectUi } from '../../stores';
import { useAddToChat } from '../chats/useAddToChat';
import { PathMenu, placeTarget } from '../openWith';
import { absolutePath } from '../openWith/openTarget';
import { currentPlace, isSamePlace, type Place, placePath } from '../sidePanel/currentPlace';
import { ChangeKindGlyph } from './ChangeKindGlyph';
import { CARD_TEXT, type CardBody, cardBody, estimatedLines, needsSides } from './cardView';
import styles from './DiffCard.module.css';
import { DiffEmptyState } from './DiffEmptyState';
import { sidesKey } from './fileSides';
import { binarySizeLabel } from './gitSummary';
import { useNearViewport } from './useNearViewport';

import type { GitChangedFile } from '@clowdy/protocol';
import type { PlaceChanges } from './PlaceChanges';

/** The body of an open card for what is known of its file. */
function Body({
    body,
    file,
    onRetry,
    onDrawn,
    wrap,
    extensions,
}: {
    body: CardBody;
    file: GitChangedFile;
    onRetry: () => void;
    onDrawn: () => void;
    wrap: boolean;
    extensions?: ReturnType<typeof useAddToChat>;
}) {
    // Words selected in the diff go to the chat with the file's path and their lines of the new text.

    switch (body.kind) {
        case 'binary':
            return <DiffEmptyState label={CARD_TEXT.binary} />;
        case 'tooLarge':
            return <DiffEmptyState label={CARD_TEXT.tooLarge} />;
        case 'note':
            return <DiffEmptyState label={body.text} />;
        case 'error':
            return <DiffEmptyState error={body.message} onRetry={onRetry} />;
        case 'loading':
            // The box the diff will take, so the list does not move when the text comes in.
            return (
                <div className={styles.loading} style={{ '--diff-lines': estimatedLines(file) } as CSSProperties}>
                    <Spinner size="xs" aria-label={m.desktop_workspace_loading_the_file()} />
                </div>
            );
        case 'diff':
            return (
                <DiffView
                    lazy
                    className={styles.diff}
                    path={file.path}
                    original={body.original}
                    modified={body.modified}
                    extensions={extensions}
                    estimatedLines={estimatedLines(file)}
                    wrap={wrap}
                    onDrawn={onDrawn}
                />
            );
    }
}

function LocalBody({ place, ...props }: Parameters<typeof Body>[0] & { place: Place }) {
    const project = useProjectState();
    const ui = useProjectUi();
    const extensions = useAddToChat(() =>
        !isSamePlace(place, currentPlace(project, ui))
            ? absolutePath(placePath(place), props.file.path)
            : props.file.path
    );
    return <Body {...props} extensions={extensions} />;
}

/**
 * One changed file of the list: a header with a chevron, the file's path (the folder dimmed, the name strong, cut at the start when it does not fit), what happened to it
 * (added, modified, deleted, renamed, with the old path of a rename under it), its added and removed lines, and a divider and `Viewed` checkbox; and, when it is
 * open, the diff of its two texts. Right-click or the context-menu key on the header opens the menu of the file's path (`PathMenu`: Open in Files, the copies of the path, `Open in…`; a file the disk has not got, a deleted one,
 * has the copies alone). Ticking `Viewed` shuts the card and unticking opens it (the model decides, and the tick shows before the daemon has answered). Its texts are asked of the cache while the card is near the scroller's edge and open, and not before, and a read that has not begun is
 * let go of when it stops being near, so a list of hundreds costs what is on screen; the header sticks to the top of the list while its diff scrolls. A card far from the edge is
 * an empty box of the height it had when it went far, or of the height it will likely take when it was never built, so the list scrolls as if it were all there. `eager` builds it
 * before the scroller has said where it is: the cards at the top of the list, which are on screen at once.
 */
export function DiffCard({
    model,
    place,
    file,
    eager = false,
}: {
    model: PlaceChanges;
    /** The place the list is of: the folder, or the worktree of the open chat, which the menu of the file's path opens it in. */
    place: Place;
    file: GitChangedFile;
    eager?: boolean;
}) {
    const countsId = useId();
    const open = !model.isFolded(file);
    const viewed = model.isViewed(file);
    const [element, setElement] = useState<HTMLElement | null>(null);
    const { near, known, height } = useNearViewport(element);
    // Whether the focus is in the card: a card is not emptied under a focused control, which would drop the focus to the page.
    const [focused, setFocused] = useState(false);
    // Whether the diff stands since the card was last built: until then the card holds the height it had.
    const [drawn, setDrawn] = useState(false);
    const contextMenu = useContextMenu();
    // An eager card is built before the scroller has said where it is; its texts still wait for that.
    const built = near || focused || (eager && !known);
    // Whether the card was open when it was last built: the height it had then stands for it only while that is still so.
    const builtOpen = useRef<boolean | undefined>(undefined);
    const request = model.requestOf(file);
    const key = sidesKey(request);
    const entry = model.sides.entryOf(request);
    // The texts of the file as they were last read stay on show while another revision of it is on its way, and are not looked for again if the cache let go of them meanwhile.
    const previous = model.sides.latestOf(request);
    const wanted = open && near && needsSides(file) && previous?.revision !== file.revision;

    useEffect(() => {
        if (!wanted) return;

        model.sides.want(request);

        // A read that still waits for its turn when the card is shut, far from the screen, edited or gone is not made.
        return () => model.sides.drop(request);
    }, [wanted, key, model]);

    useEffect(() => {
        if (built) builtOpen.current = open;
        else setDrawn(false);
    }, [built, open]);

    const renamedFrom =
        (file.kind === 'renamed' || file.kind === 'copied') && file.oldPath !== undefined ? file.oldPath : undefined;
    const Chevron = open ? ChevronDown : ChevronRight;
    const target = placeTarget(model.facts.key.projectId, place, file.path);
    const gone = file.kind === 'deleted';
    // An empty card is the size it had when it went far, while it is as open as it was then, or the size it will likely take.
    const kept = height !== undefined && builtOpen.current === open ? height : undefined;
    const body = cardBody(file, entry, previous);
    // A card that comes back is no shorter than it was until its diff is drawn again: at the size of a guess, it would pull what is on screen after it.
    const waiting = open && !drawn && (body.kind === 'loading' || body.kind === 'diff');
    const box = (
        built
            ? waiting && kept !== undefined
                ? { minHeight: kept }
                : undefined
            : kept === undefined
              ? { '--diff-lines': estimatedLines(file) }
              : { height: kept }
    ) as CSSProperties | undefined;

    // The card is one element whether it is built or empty, so the scroller's anchoring keeps a card on screen in its place while the cards around it change their height.
    return (
        <div
            ref={setElement}
            role="group"
            className={cn(styles.card, !built && styles.placeholder)}
            style={box}
            data-card={file.path}
            data-open={open || undefined}
            aria-label={file.path}
            onFocus={() => setFocused(true)}
            onBlur={event => setFocused(event.currentTarget.contains(event.relatedTarget))}
        >
            {built && (
                <>
                    <div
                        className={styles.header}
                        data-diff-row
                        data-menu-open={contextMenu.isOpen || undefined}
                        onKeyDown={event => {
                            if (model.readonlyTarget) return;
                            if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                            event.preventDefault();
                            event.stopPropagation();
                            const rect = event.currentTarget.getBoundingClientRect();
                            contextMenu.openAt(rect.left, rect.bottom);
                        }}
                        {...(model.readonlyTarget ? {} : contextMenu.areaProps)}
                    >
                        <Button
                            variant="transparent"
                            size="sm"
                            className={styles.toggle}
                            contentClassName={styles.toggleContent}
                            aria-expanded={open}
                            aria-label={`${open ? 'Fold' : 'Unfold'} ${file.path}`}
                            aria-describedby={countsId}
                            onPress={() => model.toggleFolded(file)}
                        >
                            <Chevron className={styles.chevron} aria-hidden="true" />
                            <ChangeKindGlyph kind={file.kind} variant="xs" labelled />
                            <span className={styles.title}>
                                <PathText path={file.path} />
                                {renamedFrom !== undefined && (
                                    <Text
                                        variant="xs"
                                        color="secondary"
                                        truncate
                                        className={styles.from}
                                        title={renamedFrom}
                                    >
                                        {m.desktop_renamed_from({ path: renamedFrom })}
                                    </Text>
                                )}
                            </span>
                        </Button>
                        {file.additions !== undefined && file.deletions !== undefined ? (
                            <FileDiffStat
                                id={countsId}
                                added={file.additions}
                                removed={file.deletions}
                                className={styles.counts}
                            />
                        ) : file.binary && file.size !== undefined ? (
                            <Text id={countsId} variant="xs" color="secondary" className={styles.counts}>
                                {binarySizeLabel(file)}
                            </Text>
                        ) : (
                            <span id={countsId} hidden>
                                {file.binary
                                    ? m.desktop_conversation_binary()
                                    : m.desktop_conversation_line_counts_unavailable()}
                            </span>
                        )}
                        <Separator orientation="vertical" spacing={0} className={styles.divider} aria-hidden="true" />
                        <Checkbox
                            size="sm"
                            color="contrast"
                            className={styles.viewed}
                            isSelected={viewed}
                            isDisabled={model.readonlyTarget && !model.viewedWritable}
                            aria-label={m.desktop_viewed_path({ path: file.path })}
                            onChange={selected => void model.setViewed(file, selected)}
                        >
                            <Text variant="xs" color="secondary">
                                {m.desktop_conversation_viewed()}
                            </Text>
                        </Checkbox>
                    </div>
                    <Show when={contextMenu.isOpen}>
                        <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                            <PathMenu target={target} expectGone={gone} onClose={contextMenu.close} />
                        </Popover>
                    </Show>
                    {open && (
                        <div className={styles.body}>
                            {model.readonlyTarget ? (
                                <Body
                                    body={body}
                                    file={file}
                                    wrap={model.wrapLines}
                                    onRetry={() => model.sides.retry(request)}
                                    onDrawn={() => setDrawn(true)}
                                />
                            ) : (
                                <LocalBody
                                    place={place}
                                    body={body}
                                    file={file}
                                    wrap={model.wrapLines}
                                    onRetry={() => model.sides.retry(request)}
                                    onDrawn={() => setDrawn(true)}
                                />
                            )}
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
