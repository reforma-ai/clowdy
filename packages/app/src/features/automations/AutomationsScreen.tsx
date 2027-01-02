import { Button } from '@clowdy/components/Button';
import { confirmDiscardChanges } from '@clowdy/components/modals';
import { type ComposerDoc, mentionNodes, plainTextToDoc } from '@clowdy/components/RichInput';
import * as m from '@clowdy/i18n/messages';
import { Close } from '@clowdy/icons/14';
import { ArrowLeft } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useRef } from 'react';

import { AutomationPage, NewAutomationPage } from './AutomationPage';
import styles from './Automations.module.css';
import { AutomationsList } from './AutomationsList';
import { AutomationsContext } from './context';
import { RunPage } from './RunPage';
import { RunsPage } from './RunsPage';

import type { AutomationListItem } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { AutomationsStore } from './AutomationsStore';
import type { AutomationsPlace } from './place';

/** The first words of a chat that changes an automation: its name, so the agent knows which one is meant. */
const mentionOf = (id: string, name: string): ComposerDoc => ({
    type: 'doc',
    content: [
        {
            type: 'paragraph',
            content: mentionNodes({
                id: `automation:${id}`,
                label: name,
                kind: 'automation',
                trigger: '',
                data: { name },
            }),
        },
    ],
});

/** The Automations section of a Space: its runs, its automations, and one of either. */
export const AutomationsScreen = observer(function AutomationsScreen({
    store,
    place,
    onGo,
    onComeBack,
    onOpenChat,
    onDescribe,
    onOpenTask,
    chat,
}: {
    store: AutomationsStore;
    place: AutomationsPlace;
    onGo: (place: AutomationsPlace) => void;
    /** The person left the section and wants this page of it back. */
    onComeBack: (place: AutomationsPlace) => void;
    onOpenChat: (automationId: string, doc: ComposerDoc) => void;
    onDescribe: (doc: ComposerDoc) => void;
    /** Absent when there is no place to show a task in. */
    onOpenTask?: (taskId: string) => void;
    /** The chat that changes the automation on this page, to stand beside it. */
    chat?: ReactNode;
}) {
    useEffect(() => store.watch('section'), [store]);
    const isChatOpen = chat !== undefined;
    const canOpenTask = onOpenTask !== undefined;
    const openChat = useRef(onOpenChat);
    const describe = useRef(onDescribe);
    const openTask = useRef(onOpenTask);
    useEffect(() => {
        openChat.current = onOpenChat;
        describe.current = onDescribe;
        openTask.current = onOpenTask;
    });
    const value = useMemo(
        () => ({
            store,
            go: async (next: AutomationsPlace) => {
                const { unsaved } = store;
                if (unsaved) {
                    if (!(await confirmDiscardChanges())) return;
                    store.dropDraft(unsaved);
                }
                onGo(next);
            },
            comeBack: () => onComeBack(place),
            openChat: ({ id, name }: Pick<AutomationListItem, 'id' | 'name'>) =>
                openChat.current(id, mentionOf(id, name)),
            isChatOpen,
            describeInChat: () => describe.current(plainTextToDoc(`${m.automation_describe_start()} `)),
            openTask: canOpenTask ? (taskId: string) => openTask.current?.(taskId) : undefined,
        }),
        [store, place, onGo, onComeBack, isChatOpen, canOpenTask]
    );

    // The row or the button that opened a page is gone with the page before, and the keyboard goes on from the start of this one.
    const screen = useRef<HTMLDivElement>(null);
    const shown = useRef(place);
    useEffect(() => {
        if (shown.current === place) return;
        shown.current = place;
        if (document.activeElement === document.body) screen.current?.focus({ preventScroll: true });
    }, [place]);

    // The page of the automation stays as it is, with what is not saved in it.
    const closeChat = () => {
        if (place.page === 'automation') onGo({ page: 'automation', automationId: place.automationId });
    };

    return (
        <AutomationsContext value={value}>
            <div className={styles.section} data-with-chat={isChatOpen || undefined}>
                <div ref={screen} tabIndex={-1} className={styles.screen} data-automations-page={place.page}>
                    {place.page === 'runs' && <RunsPage automationId={place.automationId} />}
                    {place.page === 'list' && <AutomationsList />}
                    {place.page === 'automation' && <AutomationPage key={place.automationId} id={place.automationId} />}
                    {place.page === 'new' && <NewAutomationPage key={place.template} template={place.template} />}
                    {place.page === 'run' && <RunPage key={place.runId} id={place.runId} />}
                </div>
                {isChatOpen && place.page === 'automation' && (
                    <aside className={styles.beside} aria-label={m.automation_change_by_chat()}>
                        <Button
                            size="sm"
                            variant="filling"
                            color="secondary"
                            iconOnly
                            className={styles.besideBack}
                            aria-label={m.automation_chat_back()}
                            onPress={closeChat}
                        >
                            <ArrowLeft />
                        </Button>
                        <Button
                            size="sm"
                            variant="filling"
                            color="secondary"
                            iconOnly
                            className={styles.besideClose}
                            aria-label={m.automation_chat_close()}
                            tooltip={m.automation_chat_close()}
                            onPress={closeChat}
                        >
                            <Close />
                        </Button>
                        <div className={styles.besideChat}>{chat}</div>
                    </aside>
                )}
            </div>
        </AutomationsContext>
    );
});
