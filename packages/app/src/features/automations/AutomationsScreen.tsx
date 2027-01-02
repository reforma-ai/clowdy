import { confirmDiscardChanges } from '@clowdy/components/modals';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useRef } from 'react';

import { AutomationPage, NewAutomationPage } from './AutomationPage';
import styles from './Automations.module.css';
import { AutomationsList } from './AutomationsList';
import { AutomationsContext } from './context';
import { RunPage } from './RunPage';
import { RunsPage } from './RunsPage';

import type { AutomationsStore } from './AutomationsStore';
import type { AutomationsPlace } from './place';

/** The Automations section of a Space: its runs, its automations, and one of either. */
export const AutomationsScreen = observer(function AutomationsScreen({
    store,
    place,
    onGo,
    onComeBack,
}: {
    store: AutomationsStore;
    place: AutomationsPlace;
    onGo: (place: AutomationsPlace) => void;
    /** The person left the section and wants this page of it back. */
    onComeBack: (place: AutomationsPlace) => void;
}) {
    useEffect(() => store.watch('section'), [store]);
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
        }),
        [store, place, onGo, onComeBack]
    );

    // The row or the button that opened a page is gone with the page before, and the keyboard goes on from the start of this one.
    const screen = useRef<HTMLDivElement>(null);
    const shown = useRef(place);
    useEffect(() => {
        if (shown.current === place) return;
        shown.current = place;
        if (document.activeElement === document.body) screen.current?.focus({ preventScroll: true });
    }, [place]);

    return (
        <AutomationsContext value={value}>
            <div ref={screen} tabIndex={-1} className={styles.screen} data-automations-page={place.page}>
                {place.page === 'runs' && <RunsPage automationId={place.automationId} />}
                {place.page === 'list' && <AutomationsList />}
                {place.page === 'automation' && <AutomationPage key={place.automationId} id={place.automationId} />}
                {place.page === 'new' && <NewAutomationPage key={place.template} template={place.template} />}
                {place.page === 'run' && <RunPage key={place.runId} id={place.runId} />}
            </div>
        </AutomationsContext>
    );
});
