import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { compareStructural, reaction } from 'mobx';
import { useEffect } from 'react';

import { externalBrowserUrl } from '../../bridge/browser';
import { SYSTEM_LINK_DESTINATIONS } from '../../bridge/linkDestinations';
import { newChatFromShell } from '../../shell/shellCommands';
import { useRootStore } from '../../stores';
import { browserPreference } from './browserPreference';
import { keepHostedBrowserLinkFor, openHostedBrowserLink } from './hostedBrowserLinks';

export function BrowserLinks() {
    const root = useRootStore();
    useEffect(() => {
        const browser = window.desktop?.browser;
        if (!browser) return;
        const stop = reaction(
            // With the built-in browser off, or no active place open, there is no panel to show a link in: main then sends every link to the system browser.
            () =>
                root.selectedProjectId && root.hasActivePlace && root.browserSettings.enabled
                    ? browserPreference.destinations
                    : SYSTEM_LINK_DESTINATIONS,
            destinations => void browser.setLinkDestinations(destinations),
            { fireImmediately: true, equals: compareStructural }
        );
        let scopeChangedAt = 0;
        let interactedAt = 0;
        const stopHosted = reaction(
            () => {
                const uiProjectId = root.selectedProjectId;
                if (!uiProjectId || !root.browserSettings.enabled) return undefined;
                const binding = root.panelPlaceBinding(uiProjectId);
                return binding && !binding.isLocal && binding.status === 'connected'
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
        const off = browser.onOpenLink(url => {
            // A link that was on its way when the browser was turned off goes to the system browser, as main now sends the rest.
            const projectId = root.selectedProjectId;
            if (!root.browserSettings.enabled || !projectId) {
                window.open(url, '_blank', 'noopener');
                return;
            }
            const binding = root.panelPlaceBinding(projectId);
            if (!root.hasActivePlace || binding?.status !== 'connected') {
                toast.error({ message: m.desktop_conversation_couldn_t_open_the_link() });
                return;
            }
            if (!binding.isLocal) {
                const address = externalBrowserUrl(url);
                if (!address) {
                    toast.error({ message: m.desktop_conversation_couldn_t_open_the_link() });
                    return;
                }
                openHostedBrowserLink(
                    { uiProjectId: projectId, daemonId: binding.daemonId, nativeProjectId: binding.project.id },
                    address
                );
                root.ui.forProject(projectId).openSidePanelTab('browser');
                return;
            }
            root.ui.forProject(projectId).openSidePanelTab('browser');
            void browser
                .command({ type: 'new', url })
                .catch(() => toast.error({ message: m.desktop_conversation_couldn_t_open_the_link() }));
        });
        const offPageShortcut = browser.onPageShortcut?.(request => {
            const available = () =>
                request.space === root.selectedProjectId &&
                root.browserSettings.enabled &&
                root.showsProjectScreen &&
                root.hasActivePlace &&
                root.panelPlaceBinding(request.space)?.isLocal === true &&
                (request.action === 'newChat' ||
                    (root.selectedProjectUi?.sidePanelOpen === true &&
                        root.selectedProjectUi.sidePanelTab === 'browser')) &&
                request.time >= scopeChangedAt &&
                request.time >= interactedAt &&
                Date.now() - request.time >= 0 &&
                Date.now() - request.time < 500;
            if (!available()) return;
            const focused = document.activeElement;
            void browser
                .command({ type: 'state' })
                .then(state => {
                    if (!available() || document.activeElement !== focused || state.selectedId !== request.tabId)
                        return;
                    if (request.action === 'reopen') {
                        // Keep subsequent reopen keys inside browser chrome after leaving the native page.
                        document
                            .querySelector<HTMLElement>('[data-browser-toast-anchor] input')
                            ?.focus({ preventScroll: true });
                        void browser.command({ type: 'reopen', space: request.space }).catch(() => undefined);
                    } else newChatFromShell(root);
                })
                .catch(() => undefined);
        });
        const offControl = browser.onControlRequested?.(chatId => {
            const projectId = root.selectedProjectId;
            if (!browser.compactPreview && root.browserSettings.enabled && root.hasActivePlace && projectId) {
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
            off();
            offControl?.();
            offPageShortcut?.();
            void browser.setLinkDestinations(SYSTEM_LINK_DESTINATIONS);
        };
    }, [root]);
    return null;
}
