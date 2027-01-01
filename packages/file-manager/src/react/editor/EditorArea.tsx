import { Alert, AlertAction, AlertDescription, AlertTitle } from '@clowdy/components/Alert';
import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { FileIcon } from '@clowdy/components/FileIcon';
import { For } from '@clowdy/components/For';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { useContextMenu } from '@clowdy/components/Popover';
import { Show } from '@clowdy/components/Show';
import { Tab, TabStrip } from '@clowdy/components/TabStrip';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { CodeSlash, EditPen, Eye, Page, Save } from '@clowdy/icons/14';
import { usesScreenKeyboard } from '@clowdy/lib/screenKeyboard';
import { observer } from 'mobx-react-lite';
import { useCallback, useRef } from 'react';

import { sizeLimit } from '../../documents/TextDocument';
import { basename, isHtmlFile, mediaKind } from '../../paths';
import { CodeEditor } from './CodeEditor';
import { closeTab } from './closeTab';
import styles from './EditorArea.module.css';
import { MarkdownPane } from './MarkdownPane';
import { TabMenu } from './TabMenu';

import type { Extension } from '@codemirror/state';
import type { ReactNode } from 'react';
import type { TextDocument } from '../../documents/TextDocument';
import type { FileManager } from '../../FileManager';
import type { TabMenuActions } from './TabMenu';

const DocumentTab = observer(function DocumentTab({
    manager,
    document,
    displayPath,
    menuItems,
    onShowInTree,
}: {
    manager: FileManager;
    document: TextDocument;
    displayPath?: (path: string) => string;
} & TabMenuActions) {
    const name = basename(document.path);
    const contextMenu = useContextMenu();

    return (
        <>
            <Tab
                label={name}
                tooltip={displayPath?.(document.path) ?? document.path}
                icon={<FileIcon path={document.path} kind="file" />}
                active={manager.tabs.active === document}
                dirty={document.dirty}
                deleted={document.deleted}
                closeLabel={m.common_close_name({ name })}
                onSelect={() => manager.tabs.activate(document.path)}
                onClose={() => void closeTab(manager, document)}
                onContextMenu={contextMenu.areaProps.onContextMenu}
                menuOpen={contextMenu.isOpen}
            />
            <Show when={contextMenu.isOpen}>
                <TabMenu
                    manager={manager}
                    document={document}
                    contextMenu={contextMenu}
                    menuItems={menuItems}
                    onShowInTree={onShowInTree}
                />
            </Show>
        </>
    );
});

const ViewToggle = observer(function ViewToggle({ document, readOnly }: { document: TextDocument; readOnly: boolean }) {
    const rich = document.renderedView === 'rich';
    const label = rich ? m.common_rich_text() : m.common_preview();

    return (
        <ToggleButtonGroup
            aria-label={m.common_view()}
            size="sm"
            className={styles.viewToggle}
            selectedKeys={[document.view]}
            onSelectionChange={keys => {
                const [view] = keys;

                if (view === 'source' || view === 'rich' || view === 'preview') {
                    document.setView(view);
                }
            }}
        >
            <ToggleButtonGroupItem value="source" iconOnly aria-label={m.common_source()} tooltip={m.common_source()}>
                <CodeSlash />
            </ToggleButtonGroupItem>
            <ToggleButtonGroupItem value={rich ? 'rich' : 'preview'} iconOnly aria-label={label} tooltip={label}>
                {rich && !readOnly ? <EditPen /> : <Eye />}
            </ToggleButtonGroupItem>
        </ToggleButtonGroup>
    );
});

const EditorTabs = observer(function EditorTabs({
    manager,
    toolbar,
    displayPath,
    menuItems,
    onShowInTree,
}: {
    manager: FileManager;
    toolbar?: ReactNode;
    displayPath?: (path: string) => string;
} & TabMenuActions) {
    // Copy so this component tracks the tab list itself.
    const documents = manager.tabs.documents.slice();
    const active = manager.tabs.active;

    return (
        <TabStrip
            end={
                <>
                    {/* A drawn keyboard has no Mod to press with S. */}
                    <Show when={usesScreenKeyboard() && active?.dirty && active}>
                        {document => (
                            <Button
                                size="sm"
                                variant="filling"
                                iconOnly
                                aria-label={m.common_save()}
                                tooltip={m.common_save()}
                                onPress={() => void document.save()}
                            >
                                <Save />
                            </Button>
                        )}
                    </Show>
                    <Show when={active?.status === 'text' && active.renderedView && active}>
                        {document => <ViewToggle document={document} readOnly={manager.readonly} />}
                    </Show>
                    {toolbar}
                </>
            }
        >
            <For each={documents}>
                {document => (
                    <DocumentTab
                        key={document.path}
                        manager={manager}
                        document={document}
                        displayPath={displayPath}
                        menuItems={menuItems}
                        onShowInTree={onShowInTree}
                    />
                )}
            </For>
        </TabStrip>
    );
});

const ConflictBar = observer(function ConflictBar({
    document,
    readOnly,
}: {
    document: TextDocument;
    readOnly: boolean;
}) {
    return (
        <Alert color="warning" className={styles.bar}>
            <AlertTitle>{m.common_changed_on_disk()}</AlertTitle>
            <AlertDescription>
                {m.common_the_file_on_disk_is_newer_than_your_edits_reload_to_discard_your_edits_or_overwrite_the_file_with_them()}
            </AlertDescription>
            <AlertAction>
                <Box direction="row" gap="sm">
                    <Button size="sm" variant="bordered" onPress={() => void document.reload()}>
                        {m.common_reload()}
                    </Button>
                    <Show when={!readOnly}>
                        <Button size="sm" onPress={() => void document.overwrite()}>
                            {m.common_overwrite()}
                        </Button>
                    </Show>
                </Box>
            </AlertAction>
        </Alert>
    );
});

const RichTextBlockedBar = observer(function RichTextBlockedBar({ reason }: { reason: string }) {
    return (
        <Alert color="warning" className={styles.bar}>
            <AlertTitle>{m.common_shown_as_source()}</AlertTitle>
            <AlertDescription>{reason}</AlertDescription>
        </Alert>
    );
});

const BinaryPreview = observer(function BinaryPreview({ path, blob }: { path: string; blob: Blob }) {
    const kind = mediaKind(path);
    const attach = useCallback(
        (element: HTMLImageElement | HTMLMediaElement | HTMLIFrameElement | null) => {
            if (!element) {
                return;
            }

            // Typed as PDF, so the frame opens the browser's PDF viewer whatever type the provider gave the blob. The app's content security policy lets a page frame a `blob:` for this.
            const url = URL.createObjectURL(kind === 'pdf' ? new Blob([blob], { type: 'application/pdf' }) : blob);

            element.src = url;

            return () => URL.revokeObjectURL(url);
        },
        [blob, kind]
    );

    return (
        <Show
            when={kind}
            fallback={
                <PanelEmptyState
                    title={m.common_binary_file()}
                    description={m.common_this_file_isn_t_utf_8_text_so_it_can_t_be_edited_here()}
                />
            }
        >
            <Show when={kind === 'image'}>
                <img ref={attach} alt={basename(path)} className={styles.media} />
            </Show>
            <Show when={kind === 'video'}>
                <video ref={attach} controls className={styles.media} />
            </Show>
            <Show when={kind === 'audio'}>
                <audio ref={attach} controls />
            </Show>
            <Show when={kind === 'pdf'}>
                <iframe ref={attach} title={basename(path)} className={styles.pdf} />
            </Show>
        </Show>
    );
});

/** The SVG with its unsaved edits, as an image: an image runs none of the file's scripts. */
const SvgPreview = observer(function SvgPreview({ document }: { document: TextDocument }) {
    const source = document.state?.doc.toString() ?? '';

    return (
        <Box className={styles.pane} align="center" justify="center" padding="xl">
            <img
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`}
                alt={basename(document.path)}
                className={styles.media}
            />
        </Box>
    );
});

/** One load of an HTML page with its scripts, in the host's frame page. The sandbox has no `allow-same-origin`, which keeps the page out of the app. */
function HtmlFrame({ source, title, path }: { source: string; title: string; path: string }) {
    const sent = useRef(false);

    return (
        <iframe
            src={path}
            sandbox="allow-scripts allow-forms"
            title={title}
            className={styles.htmlPreview}
            onLoad={event => {
                // The frame loads again once the text is written into it, and when the page navigates itself.
                if (sent.current) {
                    return;
                }

                sent.current = true;
                event.currentTarget.contentWindow?.postMessage(source, '*');
            }}
        />
    );
}

/** The HTML page with its unsaved edits. Without the host's frame page it is static: no scripts run. */
const HtmlPreview = observer(function HtmlPreview({
    document,
    previewFramePath,
}: {
    document: TextDocument;
    previewFramePath?: string;
}) {
    const source = document.state?.doc.toString() ?? '';
    const title = basename(document.path);

    return previewFramePath ? (
        // The frame page takes a text once, so a changed one needs a new frame.
        <HtmlFrame key={source} source={source} title={title} path={previewFramePath} />
    ) : (
        <iframe srcDoc={source} sandbox="" title={title} className={styles.htmlPreview} />
    );
});

/** What a tab shows when it has no text to edit. */
const DocumentPane = observer(function DocumentPane({ document }: { document: TextDocument }) {
    const { status, blob } = document;

    return (
        <Box className={styles.pane} align="center" justify="center" padding="xl">
            <Show when={status === 'loading'}>
                <PanelLoadingState />
            </Show>
            <Show when={status === 'binary' && blob}>{file => <BinaryPreview path={document.path} blob={file} />}</Show>
            <Show when={status === 'tooLarge'}>
                <PanelEmptyState
                    title={m.common_too_large_to_open()}
                    description={m.common_size_limit({ size: sizeLimit(document.path) / 1024 / 1024 })}
                />
            </Show>
            <Show when={status === 'error'}>
                <PanelEmptyState title={m.common_couldn_t_open_this_file()} description={document.error} />
            </Show>
        </Box>
    );
});

interface EditorAreaProps extends TabMenuActions {
    manager: FileManager;
    displayPath?: (path: string) => string;
    editorExtensions?: Extension;
    /** See `FileManagerViewProps.previewFramePath`. */
    previewFramePath?: string;
    /** What the host puts at the end of the tab strip, which is there while no file is open too. */
    toolbar?: ReactNode;
}

/** Tabs, the "Changed on disk" bar, and the editor or a note for the active tab. */
export const EditorArea = observer(function EditorArea({
    manager,
    editorExtensions,
    previewFramePath,
    toolbar,
    displayPath,
    menuItems,
    onShowInTree,
}: EditorAreaProps) {
    const active = manager.tabs.active;
    const text = active?.status === 'text' ? active : null;

    return (
        <Box className={styles.area}>
            <EditorTabs
                manager={manager}
                toolbar={toolbar}
                displayPath={displayPath}
                menuItems={menuItems}
                onShowInTree={onShowInTree}
            />
            <Show
                when={manager.tabs.documents.length > 0}
                fallback={
                    <PanelEmptyState
                        icon={<Page width={24} height={24} className={styles.emptyIcon} />}
                        title={m.common_open_file()}
                        description={m.common_select_a_file_from_the_tree()}
                    />
                }
            >
                <Show when={active?.conflict && active}>
                    {document => <ConflictBar document={document} readOnly={manager.readonly} />}
                </Show>
                <Show when={active?.richTextBlocked}>{reason => <RichTextBlockedBar reason={reason} />}</Show>
                <div className={styles.content}>
                    <CodeEditor
                        document={text?.view === 'source' ? text : null}
                        extensions={editorExtensions}
                        readOnly={manager.readonly}
                    />
                    <Show when={text?.view === 'rich' && text}>
                        {document => <MarkdownPane key={document.path} manager={manager} document={document} />}
                    </Show>
                    <Show when={text?.view === 'preview' && text}>
                        {document =>
                            isHtmlFile(document.path) ? (
                                <HtmlPreview
                                    key={document.path}
                                    document={document}
                                    previewFramePath={previewFramePath}
                                />
                            ) : (
                                <SvgPreview document={document} />
                            )
                        }
                    </Show>
                    <Show when={active?.status !== 'text' && active}>
                        {document => <DocumentPane document={document} />}
                    </Show>
                </div>
            </Show>
        </Box>
    );
});
