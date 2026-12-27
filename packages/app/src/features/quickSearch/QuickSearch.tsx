import { Button } from '@clowdy/components/Button';
import { FileIcon } from '@clowdy/components/FileIcon';
import { RowActionButton, RowControls } from '@clowdy/components/List';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { basename, dirname } from '@clowdy/file-manager/paths';
import * as m from '@clowdy/i18n/messages';
import { Play, Stop } from '@clowdy/icons/12';
import { ArrowUpRight, Folder, Search } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { formatDate, formatRelativeDate } from '@clowdy/lib/date';
import { observer } from 'mobx-react-lite';
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef } from 'react';

import { CommandHotkey } from '../../hotkeys';
import { StatusDot } from '../../shared';
import { ChatIcon } from '../agents/ChatIcon';
import { serverTypeIcon } from '../servers/serverIcon';
import { SERVER_CONTROL_GLYPH, serverDotTone, serverType } from '../servers/serverRows';
import { StatusIcon } from '../tasks/status';
import { Marked, visiblePreview, wordRanges } from './preview';
import styles from './QuickSearch.module.css';
import {
    type Found,
    type FoundChat,
    type FoundCommand,
    type FoundDoc,
    type FoundFile,
    type FoundLine,
    type FoundTask,
    QUICK_SEARCH_TABS,
    type QuickSearchModel,
    type QuickSearchTab,
} from './QuickSearchModel';
import { TAB_COMMANDS } from './quickSearchCommands';

export interface QuickSearchProps {
    model: QuickSearchModel;
    /** The name of the folder that is searched, when the project has more than one: which of them it is is not clear from the project's name. */
    folder?: string;
}

const PLACEHOLDERS: Record<QuickSearchTab, string> = {
    get all() {
        return m.desktop_workspace_search_all_placeholder();
    },
    get commands() {
        return m.desktop_workspace_search_commands_and_links();
    },
    get chats() {
        return m.desktop_workspace_search_chats_by_title();
    },
    get files() {
        return m.desktop_workspace_search_files_by_name();
    },
    get docs() {
        return m.desktop_workspace_search_documents_by_name();
    },
    get text() {
        return m.desktop_workspace_search_the_text_in_files();
    },
};

/** What an empty list says while nothing is typed: the commands and chats tabs list their entries directly, so they say so only when there are none. */
const HINTS: Record<QuickSearchTab, string> = {
    get all() {
        return m.desktop_workspace_search_all_hint();
    },
    get commands() {
        return m.desktop_conversation_no_commands_or_links();
    },
    get chats() {
        return m.desktop_workspace_no_chats_yet();
    },
    get files() {
        return m.desktop_workspace_type_the_name_of_a_file_or_a_part_of_its_path();
    },
    get docs() {
        return m.desktop_workspace_type_the_name_of_a_document_or_a_part_of_its_path();
    },
    get text() {
        return m.desktop_workspace_type_the_words_to_find_in_your_files();
    },
};

const EMPTY: Record<QuickSearchTab, string> = {
    get all() {
        return m.desktop_workspace_nothing_found();
    },
    get commands() {
        return m.desktop_workspace_no_commands_or_links_found();
    },
    get chats() {
        return m.desktop_workspace_no_chats_found();
    },
    get files() {
        return m.desktop_workspace_no_files_found();
    },
    get docs() {
        return m.desktop_workspace_no_documents_found();
    },
    get text() {
        return m.desktop_workspace_no_matches();
    },
};

/** The id of the row at `index`, for the field to name the row the keys are on. */
const rowId = (list: string, index: number) => `${list}-${index}`;

function emptyNotice({
    tab,
    blank,
    error,
    answered,
    pending,
}: {
    tab: QuickSearchTab;
    blank: boolean;
    error: string | null;
    answered: boolean;
    pending: boolean;
}): { text: string; isError: boolean } {
    if (blank) {
        if (tab === 'commands') {
            if (error) return { text: `Couldn't load: ${error}`, isError: true };

            return { text: answered && !pending ? HINTS.commands : '', isError: false };
        }

        return { text: HINTS[tab], isError: false };
    }

    if (error) return { text: `Couldn't search: ${error}`, isError: true };

    return { text: answered && !pending ? EMPTY[tab] : '', isError: false };
}

function Row({
    id,
    found,
    query,
    active,
    onOpen,
    onHover,
}: {
    id: string;
    found: Found;
    query: string;
    active: boolean;
    onOpen: () => void;
    onHover: () => void;
}) {
    const pressable = found.kind !== 'command' || found.primaryAction !== undefined;

    return (
        <div
            id={id}
            role="option"
            aria-selected={active}
            data-active={active || undefined}
            data-pressable={pressable || undefined}
            className={styles.row}
            onClick={onOpen}
            onMouseMove={onHover}
        >
            {found.kind === 'command' ? (
                <CommandRow found={found} query={query} />
            ) : found.kind === 'chat' ? (
                <ChatRow found={found} query={query} />
            ) : found.kind === 'task' ? (
                <TaskRow found={found} query={query} />
            ) : found.kind === 'line' ? (
                <LineRow found={found} />
            ) : (
                <FileRow found={found} query={query} />
            )}
        </div>
    );
}

const CommandRow = observer(function CommandRow({ found, query }: { found: FoundCommand; query: string }) {
    const { row, note, primaryAction, stop } = found;
    const { server } = row;
    const starting = server.status === 'starting' || row.pending === 'start';
    const type = serverType(server);

    return (
        <>
            <span className={styles.chatIcon}>{serverTypeIcon(server, type)}</span>
            <span className={styles.main}>
                <Marked text={server.name} ranges={wordRanges(server.name, query)} />
            </span>
            <span className={styles.trail}>
                {type === 'server' && <StatusDot size="sm" tone={serverDotTone(server.status)} />}
                {note && (
                    <Text truncate variant="xs" color="secondary" className={styles.meta}>
                        {starting ? <Shimmer duration={1}>{note}</Shimmer> : note}
                    </Text>
                )}
                {row.canStop && (
                    <RowControls className={styles.commandControls}>
                        <RowActionButton
                            data-action="stop"
                            icon={<Stop size={SERVER_CONTROL_GLYPH} />}
                            label={m.desktop_stop_named({ name: server.name })}
                            tooltip={m.desktop_workspace_stop()}
                            onPress={() => stop()}
                        />
                    </RowControls>
                )}
                {type === 'link' && (
                    <ArrowUpRight className={cn(styles.icon, primaryAction !== 'open' && styles.unavailableIcon)} />
                )}
                {primaryAction === 'start' && <Play size={SERVER_CONTROL_GLYPH} className={styles.icon} />}
            </span>
        </>
    );
});

function ChatRow({ found: { chat, run, unread, note }, query }: { found: FoundChat; query: string }) {
    const lastActive = formatDate(chat.updatedAt);

    return (
        <>
            <span className={styles.chatIcon}>
                <ChatIcon chat={chat} run={run} unread={unread} />
            </span>
            <span className={styles.main}>
                <Marked text={chat.title} ranges={wordRanges(chat.title, query)} />
            </span>
            <span className={styles.trail}>
                {note && (
                    <Text truncate variant="xs" color="secondary" className={styles.meta}>
                        {note}
                    </Text>
                )}
                <Text
                    variant="xs"
                    color="secondary"
                    className={styles.time}
                    title={lastActive ? m.desktop_last_active_named({ date: lastActive }) : undefined}
                >
                    {formatRelativeDate(new Date(chat.updatedAt))}
                </Text>
            </span>
        </>
    );
}

function TaskRow({ found: { task, status }, query }: { found: FoundTask; query: string }) {
    return (
        <>
            <span className={styles.chatIcon}>{status && <StatusIcon category={status.category} />}</span>
            <span className={styles.main}>
                <Marked text={task.title} ranges={wordRanges(task.title, query)} />
            </span>
            <Text variant="xs" color="secondary" className={styles.meta}>
                <Marked text={task.key} ranges={wordRanges(task.key, query)} />
            </Text>
        </>
    );
}

function FileRow({ found: { path }, query }: { found: FoundFile | FoundDoc; query: string }) {
    const folder = dirname(path);
    const name = basename(path);

    return (
        <>
            <FileIcon path={path} kind="file" className={styles.icon} />
            <span className={styles.main}>
                <Marked text={name} ranges={wordRanges(name, query)} />
            </span>
            {folder && (
                <Text truncate variant="xs" color="secondary" className={styles.meta}>
                    {folder}
                </Text>
            )}
        </>
    );
}

function LineRow({ found }: { found: FoundLine }) {
    const preview = visiblePreview(found);

    return (
        <>
            <FileIcon path={found.path} kind="file" className={styles.icon} />
            <span className={cn(styles.main, styles.code)}>
                <Marked text={preview.text} ranges={preview.ranges} />
            </span>
            <Text
                truncate
                variant="xs"
                color="secondary"
                className={cn(styles.meta, styles.end)}
            >{`${basename(found.path)}:${found.line}`}</Text>
        </>
    );
}

/**
 * The palette: a field, the rows found below it (files by their names, and the lines of files that have what was typed), and the tabs that say which of the two to
 * search. The focus stays in the field and the arrows move the row the keys are on (`aria-activedescendant`); Enter opens it, Tab changes the tab (and so do the keys that open each: the tabs show them), Escape closes.
 */
export const QuickSearch = observer(function QuickSearch({ model, folder }: QuickSearchProps) {
    const { modal } = useModalContext();
    const field = useRef<HTMLInputElement>(null);
    const tabsRef = useRef<HTMLDivElement>(null);
    const historySelection = useRef(false);
    const list = useId();
    const { tab, query, sections, rows, active, pending, error, answered, blank } = model;
    const activeIndex = active ? rows.indexOf(active) : -1;
    const emptyState = rows.length === 0 ? emptyNotice({ tab, blank, error, answered, pending }) : null;

    // After a tab was pressed with the pointer, the keys are still the field's; keep the active tab visible when tabs scroll horizontally.
    useEffect(() => {
        field.current?.focus();
        tabsRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView({
            block: 'nearest',
            inline: 'nearest',
        });
    }, [tab]);

    useLayoutEffect(() => {
        if (!historySelection.current) return;

        historySelection.current = false;

        // A recalled query can be replaced or browsed in either direction. A restored draft can be continued.
        if (model.historyDraft !== null) field.current?.select();
        else field.current?.setSelectionRange(query.length, query.length);
    }, [model, query]);

    // The row the keys moved to comes into view.
    useEffect(() => {
        if (activeIndex >= 0) document.getElementById(rowId(list, activeIndex))?.scrollIntoView({ block: 'nearest' });
    }, [list, activeIndex, active?.id]);

    const open = (found?: Found) => {
        if (model.open(found)) modal.cancel();
    };

    const onKeyDown = (event: KeyboardEvent) => {
        if (event.nativeEvent.isComposing) return;

        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            const input = field.current;

            if (
                input &&
                event.target === input &&
                !event.shiftKey &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey
            ) {
                const { selectionStart, selectionEnd } = input;
                const atEdge = step === -1 ? selectionStart === 0 : selectionEnd === query.length;
                const recalled = model.historyDraft !== null && selectionStart === 0 && selectionEnd === query.length;

                if (atEdge && (selectionStart === selectionEnd || recalled) && model.moveHistory(step)) {
                    historySelection.current = true;

                    return;
                }
            }

            model.move(step);
        } else if (event.key === 'Enter') {
            event.preventDefault();
            open();
        } else if (event.key === 'Tab') {
            event.preventDefault();
            model.stepTab(event.shiftKey ? -1 : 1);
        }
    };

    // A heading says which list is which: on the All tab always, and on a tab that has two lists (the chats and the archive).
    const headed = tab === 'all' || sections.length > 1;
    let at = 0;

    return (
        <div className={styles.palette} onKeyDown={onKeyDown}>
            <div className={styles.field}>
                <Search aria-hidden className={styles.lens} />
                <input
                    ref={field}
                    // biome-ignore lint/a11y/noAutofocus: the palette opens to be typed in
                    autoFocus
                    role="combobox"
                    aria-expanded={rows.length > 0}
                    aria-controls={list}
                    aria-activedescendant={activeIndex >= 0 ? rowId(list, activeIndex) : undefined}
                    aria-label={m.desktop_workspace_search()}
                    className={styles.input}
                    placeholder={PLACEHOLDERS[tab]}
                    spellCheck={false}
                    autoComplete="off"
                    value={query}
                    onChange={event => model.setQuery(event.target.value)}
                />
                {pending && <Spinner size="xxs" aria-label={m.common_searching()} className={styles.spinner} />}
            </div>

            {rows.length > 0 ? (
                <Scrollable className={styles.results} contentClass={styles.content}>
                    <div id={list} role="listbox" aria-label={m.desktop_workspace_results()} className={styles.list}>
                        {sections.map(section => (
                            <div key={section.id} role="group" aria-label={section.title} className={styles.section}>
                                {headed && (
                                    <Text variant="sm" color="secondary" className={styles.title}>
                                        {section.title}
                                    </Text>
                                )}
                                {section.items.map(found => {
                                    const index = at++;

                                    return (
                                        <Row
                                            key={found.id}
                                            id={rowId(list, index)}
                                            found={found}
                                            query={query}
                                            active={index === activeIndex}
                                            onOpen={() => open(found)}
                                            onHover={() => model.activate(found)}
                                        />
                                    );
                                })}
                            </div>
                        ))}
                    </div>
                </Scrollable>
            ) : (
                <div className={styles.empty} role={emptyState?.isError ? 'alert' : 'status'}>
                    {emptyState?.text ?? ''}
                </div>
            )}

            <div className={styles.footer}>
                <div
                    ref={tabsRef}
                    className={styles.tabs}
                    role="group"
                    aria-label={m.desktop_workspace_what_to_search()}
                >
                    {QUICK_SEARCH_TABS.map(({ value, label }) => (
                        <Button
                            key={value}
                            variant="filling"
                            size="sm"
                            isPressed={value === tab}
                            onPress={() => {
                                model.setTab(value);
                                field.current?.focus();
                            }}
                        >
                            {label}
                            <span className={styles.shortcut}>
                                <CommandHotkey id={TAB_COMMANDS[value]} size="xs" />
                            </span>
                        </Button>
                    ))}
                </div>

                {folder && (
                    <Text
                        variant="sm"
                        color="secondary"
                        className={styles.folder}
                        title={m.desktop_workspace_the_folder_that_is_searched()}
                    >
                        <Folder aria-hidden />
                        <span>{folder}</span>
                    </Text>
                )}
            </div>
        </div>
    );
});

/** The palette's window: up near the top of the window, as wide as its rows need, and as tall for an empty list as for a full one, so it does not move as results come. */
export function showQuickSearch(props: QuickSearchProps, { onClose }: { onClose: () => void }) {
    return Modal.create({
        id: 'quick-search',
        // Gone as soon as it is closed by any way, not when its leaving has finished: a key pressed at once opens a new one.
        onCancel: onClose,
        onClose,
        width: 680,
        padding: 0,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        closeButton: false,
        handle: false,
        scrollable: 'hidden',
        position: ['center', 'start'],
        positionOffset: { y: 96 },
        component: <QuickSearch {...props} />,
    });
}
