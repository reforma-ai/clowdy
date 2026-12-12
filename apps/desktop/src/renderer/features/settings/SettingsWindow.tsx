import { SettingsLayout, type SettingsNavItem } from '@clowdy/components/SettingsLayout';
import {
    Book,
    Cloud,
    Devices,
    Folder,
    Globe,
    Info,
    Lock,
    Mcp,
    Message,
    Page,
    PaintBucket,
    RobotMessage,
    Version,
    WorktreeFolder,
} from '@clowdy/icons/14';
import { AiProviders, Keyboard, Microphone, Notifications } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { type SettingsPage, useRootStore } from '../../stores';
import { BackendsPage, MachinesPage } from '../backends';
import { BrowserSettings } from '../browser/BrowserSettings';
import { AddEnvironmentButton } from '../remote/EnvironmentsPage';
import { AboutPage } from './AboutPage';
import { AppearancePage } from './AppearancePage';
import { ChatPage } from './ChatPage';
import { DelegationPage } from './DelegationPage';
import { DictationPage } from './DictationPage';
import { FilesPage } from './FilesPage';
import { McpSection } from './mcp';
import { NotificationsPage } from './NotificationsPage';
import { AddProjectButton, ProjectsPage } from './projects';
import { ProvidersPage } from './providers';
import { ShortcutsPage } from './ShortcutsPage';
import { SourceControlPage } from './SourceControlPage';
import { SystemAccessPage } from './SystemAccessPage';
import { SkillsSection } from './skills';
import { WorktreesPage } from './WorktreesPage';

import type { ReactNode } from 'react';

interface PageView extends SettingsNavItem {
    id: SettingsPage;
    render: (slots: { headerTarget: HTMLElement | null; footerTarget: HTMLElement | null }) => ReactNode;
}

/** The pages, top to bottom, with the group each is under in the sidebar. */
const PAGES: readonly PageView[] = [
    {
        id: 'appearance',
        label: 'Appearance',
        group: 'General',
        icon: <PaintBucket />,
        render: () => <AppearancePage />,
    },
    { id: 'chat', label: 'Chat', group: 'General', icon: <Message />, render: () => <ChatPage /> },
    {
        id: 'dictation',
        label: 'Dictation',
        group: 'General',
        icon: <Microphone size={14} />,
        render: () => <DictationPage />,
    },
    {
        id: 'notifications',
        label: 'Notifications',
        group: 'General',
        icon: <Notifications size={14} />,
        render: () => <NotificationsSettings />,
    },
    { id: 'files', label: 'Files', group: 'General', icon: <Page />, render: () => <FilesPage /> },
    { id: 'browser', label: 'Browser', group: 'General', icon: <Globe />, render: () => <BrowserSettings /> },
    {
        id: 'source-control',
        label: 'Source Control',
        group: 'General',
        icon: <Version />,
        render: () => <SourceControlPage />,
    },
    {
        id: 'shortcuts',
        label: 'Shortcuts',
        group: 'General',
        icon: <Keyboard size={14} />,
        render: () => <ShortcutsPage />,
    },
    { id: 'projects', label: 'Spaces', group: 'Workspace', icon: <Folder />, render: () => <ProjectsPage /> },
    {
        id: 'worktrees',
        label: 'Worktrees',
        group: 'Workspace',
        icon: <WorktreeFolder />,
        render: slots => <WorktreesPage {...slots} />,
    },
    { id: 'backends', label: 'Clowdy Cloud', group: 'Workspace', icon: <Cloud />, render: () => <BackendsPage /> },
    { id: 'machines', label: 'Machines', group: 'Workspace', icon: <Devices />, render: () => <MachinesPage /> },
    {
        id: 'providers',
        label: 'Providers',
        group: 'Agents',
        icon: <AiProviders size={14} />,
        render: () => <ProvidersPage />,
    },
    {
        id: 'delegation',
        label: 'Delegation',
        group: 'Agents',
        icon: <RobotMessage />,
        render: () => <DelegationPage />,
    },
    { id: 'skills', label: 'Skills', group: 'Agents', icon: <Book />, render: () => <SkillsSection /> },
    { id: 'mcp', label: 'MCPs', group: 'Agents', icon: <Mcp />, render: () => <McpSection /> },
    {
        id: 'system-access',
        label: 'System Access',
        group: 'Clowdy',
        icon: <Lock />,
        render: () => <SystemAccessPage />,
    },
    { id: 'about', label: 'About', group: 'Clowdy', icon: <Info />, render: () => <AboutPage /> },
];

function NotificationsSettings() {
    const { activity } = useRootStore();
    return <NotificationsPage activitySupported={!activity.loaded || activity.supported} />;
}

/** The main action of a page, drawn at the end of the title's line. */
function headerAction(page: SettingsPage, showAddSpace: boolean): ReactNode {
    if (page === 'projects' && showAddSpace) return <AddProjectButton />;

    return page === 'machines' ? <AddEnvironmentButton /> : undefined;
}

/**
 * Global settings, drawn by the shared `SettingsLayout`: a sidebar of the pages in their groups (no title over it), the page chosen in it under its title, and, over Projects, the page of
 * one project with a path back in the title. The window state keeps both (`UiStore.settingsPage`, `settingsProjectId`), and the layout only asks to change them.
 * Nothing here belongs to a project.
 */
export const SettingsWindow = observer(function SettingsWindow() {
    const { ui, navigationProjects: projects, projects: localProjects, sharedSpaces } = useRootStore();
    const [headerTarget, setHeaderTarget] = useState<HTMLDivElement | null>(null);
    const [footerTarget, setFooterTarget] = useState<HTMLDivElement | null>(null);
    const page = PAGES.find(candidate => candidate.id === ui.settingsPage) ?? PAGES[0]!;
    const project =
        page.id === 'projects' && ui.settingsProjectId
            ? projects.find(candidate => candidate.id === ui.settingsProjectId)
            : undefined;

    return (
        <SettingsLayout
            items={PAGES}
            edgeFade="var(--modal-background)"
            selectedId={page.id}
            onSelectedChange={id => ui.showSettingsPage(id as SettingsPage)}
            stack={project ? [{ id: project.id, label: project.name }] : []}
            onStackChange={stack => ui.setSettingsProject(stack[0]?.id ?? null)}
        >
            {/* No title over the groups: the first group's heading is right there, and the window is called Settings by where it opens from. */}
            <SettingsLayout.Sidebar aria-label="Settings pages" />
            {/* The page's own main action, at the end of the title's line: Projects has Add space, and not while a project's page is open over it; Machines has Add machine. */}
            <SettingsLayout.Content
                headerRight={
                    page.id === 'worktrees' ? (
                        <div ref={setHeaderTarget} />
                    ) : (
                        headerAction(page.id, !project && (localProjects.length > 0 || sharedSpaces.length > 0))
                    )
                }
                footer={page.id === 'worktrees' && <div ref={setFooterTarget} />}
            >
                {page.render({ headerTarget, footerTarget })}
            </SettingsLayout.Content>
        </SettingsLayout>
    );
});
