import '@clowdy/app/styles';
import './space-folder-removal.css';

import { homeFolder } from '@clowdy/app/shared/homeFolder';
import { displayError } from '@clowdy/app/shared/i18nDaemon';
import { PathText } from '@clowdy/app/shared/PathText';
import { SpaceDeletionForm } from '@clowdy/app/shared/SpaceDeletionForm';
import { initTheme } from '@clowdy/app/theme';
import { Alert, AlertDescription } from '@clowdy/components/Alert';
import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { Checkbox } from '@clowdy/components/Checkbox';
import { DialogLayout } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { setLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import type { LocaleSnapshot } from '../shared/locale';
import type {
    FolderRemovalDialog,
    SpaceDeletionChoice,
    SpaceFolderRemovalDialog,
    SpaceFolderRemovalReply,
} from '../shared/spaceFolders';

const bridge = (
    window as unknown as {
        spaceFolderRemoval: {
            load: () => Promise<SpaceFolderRemovalDialog & { locale: LocaleSnapshot['locale'] }>;
            resize: (height: number) => Promise<void>;
            apply: (choice: SpaceDeletionChoice) => Promise<SpaceFolderRemovalReply>;
            close: () => Promise<void>;
        };
    }
).spaceFolderRemoval;

function RemovalPaths({ title, paths }: { title: string; paths: string[] }) {
    if (!paths.length) return null;
    return (
        <Box gap="xs">
            <Text variant="sm" weight="medium">
                {title}
            </Text>
            {paths.map(path => (
                <Text key={path} variant="sm" color="secondary" wrap="anywhere">
                    {path}
                </Text>
            ))}
        </Box>
    );
}

/** The window is as tall as what it holds, and Escape closes it. */
function Dialog({ title, children }: { title: string; children: ReactNode }) {
    const body = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const node = body.current!;
        const report = () => void bridge.resize(node.getBoundingClientRect().height);
        const observer = new ResizeObserver(report);
        observer.observe(node);
        report();
        return () => observer.disconnect();
    }, []);

    return (
        <Box
            ref={body}
            role="alertdialog"
            aria-modal="true"
            aria-label={title}
            onKeyDown={event => {
                // While the removal runs the shell keeps the window open.
                if (event.key === 'Escape') void bridge.close();
            }}
        >
            {children}
        </Box>
    );
}

function FolderRemoval({ title, message, folderPath, paths }: FolderRemovalDialog) {
    const [trash, setTrash] = useState(false);
    const [working, setWorking] = useState(false);
    const [error, setError] = useState<string>();
    const apply = async () => {
        setError(undefined);
        setWorking(true);
        try {
            const reply = await bridge.apply({ local: true, trash });
            if (!reply.ok) throw reply.error;
            await bridge.close();
        } catch (error) {
            setError(displayError(error));
            setWorking(false);
        }
    };

    const actions = (
        <Box direction="row" gap="md" fullWidth equalWidth>
            <Button variant="bordered" autoFocus isDisabled={working} onPress={() => void bridge.close()}>
                {m.common_cancel()}
            </Button>
            <Button
                color={trash ? 'danger' : 'contrast'}
                isPending={working}
                isDisabled={working}
                onPress={() => void apply()}
            >
                {trash
                    ? m.desktop_settings_move_to_trash_action()
                    : m.desktop_settings_remove_folder_from_space_action()}
            </Button>
        </Box>
    );

    return (
        <DialogLayout title={title} actions={actions}>
            <Box gap="md">
                {message && (
                    <Text variant="md" color="secondary">
                        {message}
                    </Text>
                )}
                {paths.length > 0 ? (
                    <Checkbox isSelected={trash} onChange={setTrash} isDisabled={working}>
                        {paths.length > 1
                            ? m.desktop_settings_trash_folder_and_worktrees()
                            : m.desktop_settings_trash_removed_folder()}
                    </Checkbox>
                ) : (
                    <Text variant="sm" color="secondary">
                        {m.desktop_settings_folder_trash_unavailable()}
                    </Text>
                )}
                <Card size="sm" padding="md" gap="sm">
                    <PathText path={folderPath} variant="md" />
                    {paths.length > 1 && (
                        <Box className="max-h-40 overflow-y-auto">
                            <RemovalPaths title={m.desktop_settings_trash_linked_worktrees()} paths={paths.slice(1)} />
                        </Box>
                    )}
                </Card>
                {error && (
                    <Alert color="danger">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                )}
            </Box>
        </DialogLayout>
    );
}

if (bridge) {
    initTheme();
    void bridge
        .load()
        .then(model => {
            setLocale(model.locale);
            homeFolder.set(model.home);
            document.documentElement.lang = model.locale;
            createRoot(document.getElementById('root')!).render(
                <Dialog title={model.title}>
                    {model.type === 'delete' ? (
                        <SpaceDeletionForm
                            {...model}
                            isHere
                            onDelete={choice => bridge.apply(choice)}
                            onClose={() => void bridge.close()}
                        />
                    ) : (
                        <FolderRemoval {...model} />
                    )}
                </Dialog>
            );
        })
        .catch(() => bridge.close());
}
