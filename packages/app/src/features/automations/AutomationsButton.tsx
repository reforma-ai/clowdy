import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Workflow } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useLayoutEffect, useState } from 'react';

import { StatusDot } from '../../shared';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import styles from './AutomationsButton.module.css';
import { automationsOf } from './AutomationsStore';

/** The way to the Automations of a Space in Cloud, with how many runs wait for a person. The words leave when what stands beside them needs the room. */
export const AutomationsButton = observer(function AutomationsButton({ size }: { size: 'sm' | 'md' }) {
    const root = useRootStore();
    const ui = useProjectUi();
    const project = useProjectState();
    const store = automationsOf(root, project.id);
    useEffect(() => store?.watch('numbers'), [store]);
    // A tooltip that comes or goes makes the button anew, so the parts are kept as they are on the page now.
    const [words, setWords] = useState<HTMLSpanElement | null>(null);
    const [isNarrow, setNarrow] = useState(false);
    const waiting = store?.waitingRuns ?? 0;
    const label = waiting > 0 ? m.automations_button_waiting({ count: waiting }) : m.automations_title();

    // The words keep their size while they are hidden, so the room they need is known without showing them.
    useLayoutEffect(() => {
        const button = words?.closest('button');
        const bar = button?.closest<HTMLElement>('[data-sidebar-footer]');
        if (!words || !button || !bar) return;
        const measure = () => {
            const { paddingLeft, paddingRight, columnGap } = getComputedStyle(bar);
            const dots = bar.querySelector('nav');
            const others = [...bar.querySelectorAll('button')].filter(
                element => element !== button && !dots?.contains(element)
            );
            const taken = others.reduce((sum, { offsetWidth }) => sum + offsetWidth, dots?.scrollWidth ?? 0);
            const gaps = Number.parseFloat(columnGap) * (dots ? 2 : 1);
            const room = bar.clientWidth - Number.parseFloat(paddingLeft) - Number.parseFloat(paddingRight);
            setNarrow(taken + gaps + button.offsetHeight + words.offsetWidth > room);
        };
        measure();
        const sizes = new ResizeObserver(measure);
        sizes.observe(bar);
        sizes.observe(words);
        // Dots come and go with the Spaces, and the hidden folders with what is hidden.
        const contents = new MutationObserver(measure);
        for (const part of bar.children) contents.observe(part, { childList: true, subtree: true });
        return () => {
            sizes.disconnect();
            contents.disconnect();
        };
    }, [words]);

    if (!store) return null;

    return (
        <Button
            size={size}
            variant="filling"
            color="secondary"
            className={styles.button}
            aria-label={label}
            tooltip={isNarrow || waiting > 0 ? label : undefined}
            aria-current={ui.automations ? 'page' : undefined}
            data-open={ui.automations ? true : undefined}
            data-narrow={isNarrow || undefined}
            data-automations-trigger
            onPress={() => ui.openAutomations({ page: 'runs' })}
        >
            <span className={styles.inside}>
                <span className={styles.icon}>
                    <Workflow aria-hidden />
                    {isNarrow && waiting > 0 && <StatusDot tone="accent" size="sm" className={styles.dot} />}
                </span>
                <span ref={setWords} className={styles.words}>
                    {m.automations_title()}
                    {waiting > 0 && <span className={styles.count}>{waiting}</span>}
                </span>
            </span>
        </Button>
    );
});
