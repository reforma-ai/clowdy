import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { openExternalUrl } from '@clowdy/lib/externalLink';
import { compareStructural, reaction } from 'mobx';
import { useEffect } from 'react';

import { externalBrowserUrl } from '../../bridge/browser';
import { SYSTEM_LINK_DESTINATIONS } from '../../bridge/linkDestinations';
import { newChatFromShell } from '../../shell/shellCommands';
import { useRootStore } from '../../stores';
import { chatFolder } from '../agents/agentTree';
import { chatPlace, isSamePlace, panelPlace } from '../sidePanel/currentPlace';
import { panelPlaceTarget } from '../sidePanel/infoSelection';
import { browserPreference } from './browserPreference';
import { browserOf, openOnBoundDevice, otherDeviceOf, tabSpaceOf } from './deviceBrowser';
import { keepHostedBrowserLinkFor } from './hostedBrowserLinks';

export function BrowserLinks() {
    const root = useRootStore();
    useEffect(() => {
        const browser = window.desktop?.browser;
        if (!browser) return;
        const stop = reaction(
            // With the built-in browser off, or no active place open, there is no panel to show a link in: main then sends every link to the system browser.
            () => {
                if (!root.selectedProjectId || !root.hasActivePlace || !root.ui.hasPanelTab('browser'))
                    return SYSTEM_LINK_DESTINATIONS;
                // localhost of another device is not one the system browser of this computer can reach.
                return otherDeviceOf(root.panelPlaceBinding(root.selectedProjectId))
                    ? { ...browserPreference.destinations, local: 'clowdy' as const }
                    : browserPreference.destinations;
            },
            destinations => void browser.setLinkDestinations(destinations),
            { fireImmediately: true, equals: compareStructural }
        );
        let scopeChangedAt = 0;
        let interactedAt = 0;
        const stopHosted = reaction(
            () => {
                const uiProjectId = root.selectedProjectId;
                if (!uiProjectId || !root.ui.hasPanelTab('browser')) return undefined;
                const binding = root.panelPlaceBinding(uiProjectId);
                return binding && otherDeviceOf(binding) && binding.status === 'connected'
                    ? { uiProjectId, daemonId: binding.daemonId, nativeProjectId: binding.project.id }
                    : undefined;
            },
            target => {
                scopeChangedAt = Date.now();
                keepHostedBrowserLinkFor(target);
            },
            { equals: compareStructural }
        );
        const interaction = () => {
            interactedAt = Date.now();
        };
        document.addEventListener('pointerdown', interaction, true);
        document.addEventListener('keydown', interaction, true);
        // The browser shows the tabs of the space the window shows, and a tab opened now belongs to it.
        const stopSpace = reaction(
            () => (root.selectedProjectId && root.hasActivePlace ? root.selectedProjectId : null),
            space => {
                scopeChangedAt = Date.now();
                void browser.command({ type: 'space', space }).catch(() => undefined);
            },
            { fireImmediately: true }
        );
        const stopChat = reaction(
            () => {
                if (!root.selectedProjectId || !root.hasActivePlace) return null;
                const projectUi = root.ui.forProject(root.selectedProjectId);
                return projectUi.draft ? null : projectUi.chatId;
            },
            chatId => void browser.setActiveChat?.(chatId),
            { fireImmediately: true }
        );
        const stopPanelContext = reaction(
            () => {
                const uiProjectId = root.selectedProjectId;
                if (!uiProjectId || !root.hasActivePlace || !root.showsProjectScreen || !root.browserSettings.enabled)
                    return null;
                const ui = root.ui.forProject(uiProjectId);
                const { binding, activeProject } = panelPlaceTarget(root, root.selectedProject, ui);
                const daemonId = otherDeviceOf(binding);
                if (!binding || !daemonId || binding.status !== 'connected' || !activeProject) return null;
                const place = panelPlace(activeProject, ui);
                if (!place?.folder?.id) return null;
                const chat = !ui.draft && ui.chatId ? activeProject.chats.get(ui.chatId) : undefined;
                const chatMatchesPlace =
                    chat !== undefined &&
                    isSamePlace(
                        place,
                        chatPlace(
                            activeProject.project.folders,
                            chat,
                            chatFolder(activeProject.chats, activeProject.project.folders, chat.id)?.folder
                        )
                    );
                return {
                    daemonId,
                    projectId: binding.project.id,
                    place: {
                        folderId: place.folder.id,
                        ...(place.workspace?.id && { workspaceId: place.workspace.id }),
                    },
                    ...(chatMatchesPlace && { chatId: chat.id }),
                };
            },
            context => void browser.setPanelContext?.(context)?.catch(() => undefined),
            { fireImmediately: true, equals: compareStructural }
        );
        const off = browser.onOpenLink(url => {
            // A link that was on its way when the browser was turned off goes to the system browser, as main now sends the rest.
            const projectId = root.selectedProjectId;
            if (!root.ui.hasPanelTab('browser') || !projectId) {
                openExternalUrl(url, { features: 'noopener' });
                return;
            }
            const binding = root.panelPlaceBinding(projectId);
            if (!root.hasActivePlace || binding?.status !== 'connected') {
                toast.error({ message: m.desktop_conversation_couldn_t_open_the_link() });
                return;
            }
            if (otherDeviceOf(binding)) {
                const address = externalBrowserUrl(url);
                if (!address) {
                    toast.error({ message: m.desktop_conversation_couldn_t_open_the_link() });
                    return;
                }
                openOnBoundDevice(root, projectId, address);
                return;
            }
            root.ui.forProject(projectId).openSidePanelTab('browser');
            void browser
                .command({ type: 'new', url })
                .catch(() => toast.error({ message: m.desktop_conversation_couldn_t_open_the_link() }));
        });
        const offPageShortcut = browser.onPageShortcut?.(request => {
            const uiProjectId = root.selectedProjectId;
            if (!uiProjectId) return;
            const tabs = browserOf(root.panelPlaceBinding(uiProjectId), uiProjectId);
            const available = () =>
                uiProjectId === root.selectedProjectId &&
                request.space === tabSpaceOf(root.panelPlaceBinding(uiProjectId), uiProjectId) &&
                root.ui.hasPanelTab('browser') &&
                root.showsProjectScreen &&
                root.hasActivePlace &&
                root.panelPlaceBinding(uiProjectId) !== undefined &&
                // The page belongs to the device the panel shows: this computer's tabs name none.
                otherDeviceOf(root.panelPlaceBinding(uiProjectId)) === request.daemonId &&
                (request.action === 'newChat' ||
                    (root.selectedProjectUi?.sidePanelOpen === true &&
                        root.selectedProjectUi.sidePanelTab === 'browser')) &&
                request.time >= scopeChangedAt &&
                request.time >= interactedAt &&
                Date.now() - request.time >= 0 &&
                Date.now() - request.time < 500;
            if (!tabs || !available()) return;
            const focused = document.activeElement;
            void tabs
                .command({ type: 'state' })
                .then(state => {
                    if (!available() || document.activeElement !== focused || state.selectedId !== request.tabId)
                        return;
                    if (request.action === 'reopen') {
                        // Keep subsequent reopen keys inside browser chrome after leaving the native page.
                        document
                            .querySelector<HTMLElement>('[data-browser-toast-anchor] input')
                            ?.focus({ preventScroll: true });
                        void tabs.command({ type: 'reopen', space: request.space }).catch(() => undefined);
                    } else newChatFromShell(root);
                })
                .catch(() => undefined);
        });
        const offControl = browser.onControlRequested?.(chatId => {
            const projectId = root.selectedProjectId;
            if (!browser.compactPreview && root.ui.hasPanelTab('browser') && root.hasActivePlace && projectId) {
                const projectUi = root.ui.forProject(projectId);
                if (!projectUi.draft && projectUi.chatId === chatId) projectUi.openSidePanelTab('browser');
            }
        });
        return () => {
            stop();
            stopSpace();
            stopHosted();
            keepHostedBrowserLinkFor();
            document.removeEventListener('pointerdown', interaction, true);
            document.removeEventListener('keydown', interaction, true);
            stopChat();
            stopPanelContext();
            void browser.setPanelContext?.(null)?.catch(() => undefined);
            off();
            offControl?.();
            offPageShortcut?.();
            void browser.setLinkDestinations(SYSTEM_LINK_DESTINATIONS);
        };
    }, [root]);
    return null;
}
