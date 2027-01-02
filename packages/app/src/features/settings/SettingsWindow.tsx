import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { SettingsLayout, type SettingsNavItem, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import {
    Book,
    Business,
    Desktop,
    Devices,
    Folder,
    Globe,
    Info,
    Lock,
    Mcp,
    MemoryCard,
    Message,
    Page,
    PaintBucket,
    RobotMessage,
    Tool,
    User,
    Version,
    WorktreeFolder,
} from '@clowdy/icons/14';
import { AiProviders, Chart, Keyboard, Microphone, Notifications } from '@clowdy/icons/16';
import { usesScreenKeyboard } from '@clowdy/lib/screenKeyboard';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useRef, useState } from 'react';

import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { type SettingsPage, useRootStore } from '../../stores';
import { devicePreferences } from '../../stores/devicePreferences';
import { MachinesPage } from '../backends';
import { backends } from '../backends/backendsStore';
import { deviceChoices } from '../backends/useDevice';
import { BrowserSettings } from '../browser/BrowserSettings';
import { canClearBrowsingData } from '../browser/ClearBrowsingDataDialog';
import { notificationPreferences } from '../notifications/notificationPreferences';
import { NO_MASCOT_SHAPE, useMascotAppearance } from '../sidePanel/mascotAppearance';
import { sshKeySharing } from '../sshKeys/sshKeySharing';
import { AboutPage } from './AboutPage';
import { AppearancePage } from './AppearancePage';
import { AccountPage } from './account/AccountPage';
import { ChatPage } from './ChatPage';
import { ComputerUsePage } from './ComputerUsePage';
import { DelegationPage } from './DelegationPage';
import { DeveloperToolsPage } from './DeveloperToolsPage';
import { DictationPage } from './DictationPage';
import { FilesPage } from './FilesPage';
import { McpSection } from './mcp';
import { MemoryPage } from './memory/MemoryPage';
import { NotificationsPage } from './NotificationsPage';
import { OrganizationPage } from './organization/OrganizationPage';
import { useOrganizationDirectory } from './organization/useDirectory';
import { AddProjectButton, ProjectsPage } from './projects';
import { ProvidersPage } from './providers';
import { SecurityPage } from './SecurityPage';
import {
    MACHINE_SCOPED_SETTINGS_PAGES,
    MachineHeaderSelect,
    SettingsDaemonScope,
    selectedSettingsTransport,
} from './SettingsDaemonScope';
import { ShortcutsPage } from './ShortcutsPage';
import { SourceControlPage } from './SourceControlPage';
import { buildDynamicSettingsEntries, searchSettings } from './settingsSearchIndex';
import { SkillsSection } from './skills';
import { UsagePage } from './usage/UsagePage';
import { WorktreesPage } from './WorktreesPage';

import type { ProjectId } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { DeviceSettingsRow } from '../backends/DeviceSettingsDialog';

interface PageView extends SettingsNavItem {
    id: SettingsPage;
    render: (slots: {
        headerTarget: HTMLElement | null;
        footerTarget: HTMLElement | null;
        organizationDirectory: ReturnType<typeof useOrganizationDirectory>;
        deviceSettingsSearch?: DeviceSettingsRow;
        onDeviceSettingsSearchOpened: () => void;
    }) => ReactNode;
}

/** The pages, top to bottom, with the group each is under in the sidebar. */
const PAGES: readonly PageView[] = [
    {
        id: 'account',
        label: 'Account',
        group: 'Cloud',
        icon: <User />,
        render: () => <AccountPage />,
    },
    {
        id: 'organization',
        get label() {
            return m.web_organizations();
        },
        group: 'Cloud',
        icon: <Business />,
        render: ({ organizationDirectory }) => <OrganizationPage directory={organizationDirectory} />,
    },
    {
        id: 'appearance',
        get label() {
            return m.desktop_appearance();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <PaintBucket />,
        render: () => <AppearancePage />,
    },
    {
        id: 'chat',
        get label() {
            return m.desktop_conversation_chat();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <Message />,
        render: () => <ChatPage />,
    },
    {
        id: 'dictation',
        get label() {
            return m.desktop_dictation();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <Microphone size={14} />,
        render: () => <DictationPage />,
    },
    {
        id: 'notifications',
        get label() {
            return m.desktop_notifications();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <Notifications size={14} />,
        render: () => <NotificationsSettings />,
    },
    {
        id: 'files',
        get label() {
            return m.desktop_files();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <Page />,
        render: () => <FilesPage />,
    },
    {
        id: 'browser',
        get label() {
            return m.desktop_browser();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <Globe />,
        render: () => <BrowserSettings />,
    },
    {
        id: 'computer-use',
        get label() {
            return m.desktop_computer_use();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <Desktop />,
        render: () => <ComputerUsePage />,
    },
    {
        id: 'source-control',
        get label() {
            return m.desktop_source_control();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <Version />,
        render: () => <SourceControlPage />,
    },
    {
        id: 'developer-tools',
        get label() {
            return m.desktop_tools_title();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <Tool />,
        render: ({ headerTarget }) => <DeveloperToolsPage headerTarget={headerTarget} />,
    },
    {
        id: 'shortcuts',
        get label() {
            return m.desktop_shortcuts();
        },
        get group() {
            return m.desktop_general();
        },
        icon: <Keyboard size={14} />,
        render: () => <ShortcutsPage />,
    },
    {
        id: 'projects',
        label: 'Spaces',
        get group() {
            return m.desktop_workspace();
        },
        icon: <Folder />,
        render: () => <ProjectsPage />,
    },
    {
        id: 'worktrees',
        label: 'Worktrees',
        get group() {
            return m.desktop_workspace();
        },
        icon: <WorktreeFolder />,
        render: slots => <WorktreesPage {...slots} />,
    },
    {
        id: 'machines',
        get label() {
            return m.desktop_machines();
        },
        get group() {
            return m.desktop_workspace();
        },
        icon: <Devices />,
        render: ({ deviceSettingsSearch, onDeviceSettingsSearchOpened }) => (
            <MachinesPage settingsSearch={deviceSettingsSearch} onSettingsSearchOpened={onDeviceSettingsSearchOpened} />
        ),
    },
    {
        id: 'providers',
        get label() {
            return m.desktop_providers();
        },
        get group() {
            return m.desktop_conversation_agents();
        },
        icon: <AiProviders size={14} />,
        render: () => <ProvidersPage />,
    },
    {
        id: 'delegation',
        get label() {
            return m.desktop_delegation();
        },
        get group() {
            return m.desktop_conversation_agents();
        },
        icon: <RobotMessage />,
        render: () => <DelegationPage />,
    },
    {
        id: 'skills',
        get label() {
            return m.desktop_settings_extra_skills();
        },
        get group() {
            return m.desktop_conversation_agents();
        },
        icon: <Book />,
        render: () => <SkillsSection />,
    },
    {
        id: 'memory',
        get label() {
            return m.desktop_memory();
        },
        get group() {
            return m.desktop_conversation_agents();
        },
        icon: <MemoryCard />,
        render: () => <MemoryPage />,
    },
    {
        id: 'mcp',
        label: 'MCPs',
        get group() {
            return m.desktop_conversation_agents();
        },
        icon: <Mcp />,
        render: () => <McpSection />,
    },
    {
        id: 'security',
        get label() {
            return m.desktop_security();
        },
        group: 'Clowdy',
        icon: <Lock />,
        render: () => <SecurityPage />,
    },
    {
        id: 'usage',
        get label() {
            return m.desktop_usage();
        },
        group: 'Clowdy',
        icon: <Chart size={14} />,
        render: ({ headerTarget }) => <UsagePage headerTarget={headerTarget} />,
    },
    {
        id: 'about',
        get label() {
            return m.desktop_about();
        },
        group: 'Clowdy',
        icon: <Info />,
        render: () => <AboutPage />,
    },
];

function NotificationsSettings() {
    const { activity } = useRootStore();
    return <NotificationsPage activitySupported={!activity.loaded || activity.supported} />;
}

/** Clears uncontrolled sub-pane stack when `UiStore` switches pages programmatically. */
function SettingsPageStackReset({ pageId }: { pageId: SettingsPage }) {
    const { reset } = useSettingsLayout();
    const prevPageId = useRef(pageId);

    useEffect(() => {
        if (prevPageId.current !== pageId) {
            prevPageId.current = pageId;
            if (pageId !== 'projects' && pageId !== 'organization') reset();
        }
    }, [pageId, reset]);

    return null;
}

/** The main action of a page, drawn at the end of the title's line. */
function headerAction(page: SettingsPage, showAddSpace: boolean): ReactNode {
    if (page === 'projects' && showAddSpace) return <AddProjectButton />;
    if (page === 'source-control' || MACHINE_SCOPED_SETTINGS_PAGES.has(page)) return <MachineHeaderSelect />;

    return undefined;
}

/** Keeps SettingsLayout stack cleared when UiStore switches pages externally. */
function SettingsJumpSync() {
    const { ui } = useRootStore();
    const { jumpTo } = useSettingsLayout();
    const request = ui.settingsJumpRequest;
    const handled = useRef(0);

    useEffect(() => {
        if (!request || request.token === handled.current) return;
        handled.current = request.token;
        jumpTo({ pageId: request.pageId, targetId: request.targetId });
        ui.clearSettingsJumpRequest(request.token);
    }, [request, jumpTo, ui]);

    return null;
}

const WEB_EXCLUDED_SETTINGS_PAGES = new Set<SettingsPage>([
    'dictation',
    'browser',
    'computer-use',
    'security',
    'about',
]);

/**
 * Global settings, drawn by the shared `SettingsLayout`: a sidebar of the pages in their groups (no title over it), the page chosen in it under its title, and, over Projects, the page of
 * one project with a path back in the title. The window state keeps both (`UiStore.settingsPage`, `settingsProjectId`), and the layout only asks to change them.
 * Nothing here belongs to a project.
 */
export const SettingsWindow = observer(function SettingsWindow() {
    const root = useRootStore();
    const { ui, allSharedSpaces: sharedSpaces } = root;
    const localProjects = [...root.projects, ...root.directSshProjects];
    // A keyboard on the screen has no keys to press a shortcut with.
    const hasShortcuts = !usesScreenKeyboard();
    const [searchQuery, setSearchQuery] = useState('');
    const [deviceSettingsSearch, setDeviceSettingsSearch] = useState<DeviceSettingsRow>();
    const [headerTarget, setHeaderTarget] = useState<HTMLDivElement | null>(null);
    const [footerTarget, setFooterTarget] = useState<HTMLDivElement | null>(null);
    const webAuth = root.webAuth;
    const hasWebAuth = Boolean(webAuth);
    const activeBackends = root.backends ?? backends;
    const hasCloud = Boolean(activeBackends.bridge);
    const hasAccount = hasWebAuth || (hasCloud && root.ownsSignIn);
    const hasAppVersion = Boolean(getMobilePlatformHooks().getAppVersion);
    const hasManagedSession = root.ownSessions.some(session => !(window.desktop && session === root.primarySession));
    const hasReleaseChannel =
        Boolean(window.desktop?.setReleaseChannel) || devicePreferences.isShared || hasManagedSession;
    const hasSshKeys = Boolean(sshKeySharing.bridge);
    const hasDevices = deviceChoices(root, ui.settingsDaemonId).devices.length > 0;
    const visiblePages = useMemo(
        () =>
            PAGES.filter(candidate => {
                if (root.isWebPage && WEB_EXCLUDED_SETTINGS_PAGES.has(candidate.id)) {
                    if (candidate.id === 'security') return hasSshKeys || hasDevices;
                    return candidate.id === 'about' && (hasAppVersion || hasReleaseChannel);
                }
                if (!hasShortcuts && candidate.id === 'shortcuts') return false;
                if (candidate.id === 'account' && !hasAccount) return false;
                if (candidate.id === 'organization' && !hasWebAuth) return false;
                return true;
            }),
        [root.isWebPage, hasWebAuth, hasAccount, hasShortcuts, hasAppVersion, hasReleaseChannel, hasSshKeys, hasDevices]
    );
    const spaces = root.inSpaceOrder([...localProjects, ...sharedSpaces.map(choice => root.sharedProject(choice))]);
    const scopedTransport = selectedSettingsTransport(root);
    const scopedAgents = scopedTransport ? root.agentsFor({ transport: scopedTransport }).agents : [];
    const cloud = activeBackends.activeRemote;
    const indicator = notificationPreferences.effectiveIndicator(notificationPreferences.resolvedCapabilities());
    const mascot = useMascotAppearance();
    const searchResults = searchQuery.trim()
        ? searchSettings(
              searchQuery,
              visiblePages,
              buildDynamicSettingsEntries({
                  agents: scopedAgents,
                  spaces: spaces.map(space => ({ id: space.id, name: space.name })),
              }),
              {
                  cloudOnly: root.cloudOnly,
                  compact: ui.compact,
                  hasWebAuth,
                  hasCloud,
                  hasRemoteAccess: Boolean(activeBackends.bridge && cloud),
                  hasWorkPlace: Boolean(activeBackends.bridge?.setRemoteDevicesPaused),
                  hasSshKeys,
                  // Of the web pages only the phone app has keys to lend.
                  isPhoneSshKeys: root.isWebPage,
                  hasReleaseChannel,
                  canClearBrowsingData: canClearBrowsingData(),
                  hasComputerUse: Boolean(window.desktop?.platform === 'darwin' && window.desktop.computerAccess),
                  showsIdleActivity: indicator === 'notch' || indicator === 'dynamic-island',
                  isDarwin: window.desktop?.platform === 'darwin',
                  mascotHidden: mascot.shape === NO_MASCOT_SHAPE,
              }
          )
        : [];
    const page = visiblePages.find(candidate => candidate.id === ui.settingsPage) ?? visiblePages[0]!;
    const organizationDirectory = useOrganizationDirectory(page.id === 'organization' ? webAuth : undefined);
    const slots = {
        headerTarget,
        footerTarget,
        organizationDirectory,
        deviceSettingsSearch,
        onDeviceSettingsSearchOpened: () => setDeviceSettingsSearch(undefined),
    };
    const organizationId = page.id === 'organization' ? ui.settingsOrganizationId : null;
    const organizationStack = organizationId
        ? [{ id: organizationId, label: organizationDirectory.organization?.name ?? m.web_organizations() }]
        : [];
    const openedId = page.id === 'projects' ? ui.settingsProjectId : undefined;
    // The page is of this computer's project when it has one, as `ProjectsPage` picks it.
    const project = openedId
        ? (localProjects.find(({ id }) => id === openedId) ?? root.projectById(openedId))
        : undefined;
    const projectStack =
        page.id === 'projects'
            ? project
                ? [{ id: project.id, label: project.name }]
                : ui.settingsProjectId && ui.settingsProjectLabel
                  ? [{ id: ui.settingsProjectId, label: ui.settingsProjectLabel }]
                  : []
            : undefined;

    return (
        <SettingsLayout
            items={visiblePages}
            edgeFade="var(--modal-background)"
            pageShown={ui.settingsPageShown}
            onPageShownChange={shown => ui.setSettingsPageShown(shown)}
            selectedId={page.id}
            onSelectedChange={id => ui.showSettingsPage(id as SettingsPage)}
            stack={page.id === 'organization' ? organizationStack : projectStack}
            onStackChange={
                page.id === 'organization'
                    ? stack => ui.setSettingsOrganization(stack[0]?.id ?? null)
                    : page.id === 'projects'
                      ? stack => ui.setSettingsProject(stack[0]?.id ?? null)
                      : undefined
            }
        >
            {/* No title over the groups: the first group's heading is right there, and the window is called Settings by where it opens from. */}
            <SettingsPageStackReset pageId={page.id} />
            <SettingsJumpSync />
            <SettingsLayout.Sidebar
                aria-label={m.desktop_settings_pages()}
                search={{
                    query: searchQuery,
                    onQueryChange: setSearchQuery,
                    results: searchResults,
                    onSelectResult: result => {
                        const pageId = result.pageId as SettingsPage;
                        if (pageId === 'projects' && result.stack?.[0]) {
                            ui.openProjectSettings(result.stack[0].id as ProjectId, result.stack[0].label);
                        } else if (pageId === 'account' && result.stack?.some(item => item.id === 'sessions')) {
                            ui.showSettingsPage('account');
                            ui.setSettingsAccountSection('sessions');
                        } else {
                            ui.showSettingsPage(pageId);
                            if (result.targetId === 'machines.sleep-mode' || result.targetId === 'machines.database') {
                                setDeviceSettingsSearch(result.targetId);
                            }
                        }
                    },
                }}
            />
            {/* The page's own main action, at the end of the title's line: Projects has Add space, and not while a project's page is open over it. */}
            <SettingsLayout.Content
                headerRight={
                    page.id === 'worktrees' || page.id === 'usage' ? (
                        <div key={page.id} ref={setHeaderTarget} />
                    ) : page.id === 'developer-tools' ? (
                        <Box key={page.id} direction="row" align="center" gap="md">
                            <div ref={setHeaderTarget} />
                            <MachineHeaderSelect />
                        </Box>
                    ) : (
                        headerAction(
                            page.id,
                            !project && !ui.settingsProjectId && (localProjects.length > 0 || sharedSpaces.length > 0)
                        )
                    )
                }
                footer={page.id === 'worktrees' && <div key={page.id} ref={setFooterTarget} />}
            >
                {MACHINE_SCOPED_SETTINGS_PAGES.has(page.id) ? (
                    <SettingsDaemonScope>{page.render(slots)}</SettingsDaemonScope>
                ) : (
                    page.render(slots)
                )}
            </SettingsLayout.Content>
        </SettingsLayout>
    );
});
